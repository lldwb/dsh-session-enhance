# Changelog

本插件的改动都记在这里；版本号遵循 `.` 分段语义（大版本 = 结构性/破坏性，中版本 = 新能力，
小版本 = 修复与文档）。

## 2.4.3 — 2026-12-28

### 补丁：沉淀 2.4.2 的 rc.1 压缩契约适配复盘与检查表

- 新增 `docs/retrospective-2.4.2.md`：记录 `agent/request-finish` 与官方压缩接管的去重边界、压缩公式/默认值/检查点解析、真实 Loader 暴露的 `inputTokens` NaN 与标签内联问题、摘要 effort 覆盖规则、保留的分块摘要/重试/超时等差异能力，以及“下次适配检查表”。
- README 文档索引加入 2.4.2 复盘；`test/docs-contract.test.mjs` 增加存在性、长度、关键锚点与 README 指针断言。
- 版本 2.4.2 → 2.4.3（纯文档/测试，补丁档）。

## 2.4.2 — 2026-12-28

### 补丁：适配 DSH 0.4.0-rc.1（压缩口径、request-finish 瘦身兜底与检查点解析）

- **移除已删除事件与重复补偿**：rc.1 移除了 `agent/request-error`，官方 `compaction-basic` 改为在 `agent/request-finish` 上处理规范 `CONTEXT_WINDOW_EXCEEDED`、降额 `max-tokens` 与 `maxOverflowRetries`（默认 1），并内置压力失败熔断 `maxPressureFailures`（默认 3），同时 `llm-retry` 在 `always` 模式先询问下游恢复。插件删除了 `agent/request-error` 监听、`session/event` 的 `llm/retry` 绕行补丁、`pendingOverflowTimers`、重入错误计数与旧 `overflowCompactions` 状态；`overflow.mjs` 删除 `isSessionReentryError`。规范 `CONTEXT_WINDOW_EXCEEDED` 完全交给官方（`diag.overflowDelegated` 记录委托次数），插件不再重复计数/尝试。
- **保留瘦身兜底**：仅当适配器把明确超限文案（如 `Input too long: model limit N tokens, requested M tokens`）误分类为非规范 code（如 `INVALID_REQUEST`）且官方按 code 不处理时生效。监听器仍以 `prepend` 挂 `agent/request-finish`：规范 `CONTEXT_WINDOW_EXCEEDED`、`aborted` 与非超限失败一律 `next()` 交给官方/下游；只对 `reason.kind === 'error'`（`aborted` 不重试）、信号未中止、命中超限文案且 code 不是规范 `CONTEXT_WINDOW_EXCEEDED` 的失败直接调用 `compactIfNeeded('context-overflow')`，表层 `replaceGeneration` 前进后返回 `{ kind: 'retry' }`（每 agent 一次，成功响应/空闲时重置）；兜底拿不到引擎/空转/失败时再 `next()` 交回下游。`diag` 更新为 `overflowSeen` / `overflowDelegated` / `overflowAttempted` / `overflowFailed` / `overflowEmpty` / `overflowLastError`；`describe` 移除 `maxOverflowRetries`，改为 `overflowFallbackRetries`。
- **压缩公式/默认值对齐 rc.1**：`lib/compact/tiers.mjs` 的压力预算改为 `contextWindow − headroomTokens`（不再扣输出预留/摘要预留），触发阈值 `floor(min(contextWindow × ratio, pressureBudget))`；`DEFAULT_HEADROOM_TOKENS` 65536 → **32768**，并优先读取该 agent 引擎已解析的 `config.headroomTokens`（显式 headroom 覆盖生效）。`effectiveWindow` 改为模型窗口本身。插件自有默认 `pruneRatio 0.6` / `compactRatio 0.8` 保持不变并在代码与 README 明确标注为**显式覆盖**（官方默认 `thresholdRatio` 为 0.9）；`autoCompact: false` 时交还官方 0.9 阈值与官方熔断。`DEFAULT_SUMMARY_RESERVE_TOKENS` / `summaryReserveFor` 仅保留用于分块预算与诊断，不再参与阈值；`DEFAULT_MAX_OVERFLOW_RETRIES` 移除（改用 `OVERFLOW_FALLBACK_RETRIES = 1`）。
- **rc.1 真实 Loader 暴露并修复的分块摘要缺陷**：官方 `summarizeWithLlm` 现在读取 `input.inputTokens` 计算输出上限（`fittedOutputCap(config.maxTokens, contextWindow, inputTokens + instruction)`）；插件分块总摘要传入的精简输入缺少 `inputTokens`，导致 `maxTokens` 变成 `NaN`，`compaction/summary` 被 Session 拒绝（`carries non-JSON-serializable data`）。新增 `withInputTokens`：单次摘要与分块总摘要调用官方 summarizer 前，缺失/非法 `inputTokens` 时用本地估算补齐（保留官方原始估值）；新增单测断言。
- **rc.1 检查点解析**：rc.1 检查点前导语内联提到 `<compacted-summary>` 与 `<recent-messages>`，默认 `retainTail: false` 还会在 `</compacted-summary>` 后附成块的 `<recent-messages>…</recent-messages>`（或 `quoteBeforeSummary` 时放在摘要前）。`lib/service.mjs` 的 `checkpointTextOf` 改为先剥掉成块的 `<recent-messages>`，再从最后一个 closing tag 往前定位真正的 opening tag，避免把引导语/说明当成摘要；新增摘要前/后两种 `recent-messages` 的单测。
- **摘要 reasoning effort**：rc.1 官方单次摘要把当前路由的 `reasoningEffort` 原样复制给同路由压缩请求；`lib/compact/summary-effort.mjs` 在配置显式档位（默认 `low`）时覆盖这种与路由完全一致的复制值，配置 `inherit` 时保留路由值，调用方显式传入的非复制值不被覆盖；新增单测。
- **e2e 与补丁**：`scripts/e2e/mock-anthropic-server.mjs`、`selftest.mjs`、`README.md` 更新为 rc.1 官方压缩指令稳定片段 `You are performing a CONTEXT CHECKPOINT COMPACTION`；`scripts/e2e/sandbox-patch.yml` 显式配置 rc.1 合法键 `retainTail: true`、`retainRatio: 0.1`、`minSummaryTokens: 1024`（保留 `thresholdRatio 0.5` / `headroomTokens 2048` / `maxTokens 1024`）。`lib/compact/summarizer.mjs`、`lib/llm/timeouts.mjs`、`lib/service.mjs` 注释同步 rc.1 事实；`lib/build.mjs` 构建戳 `2026-12-28.2`。
- **保留的独特能力**：分块摘要（官方不拆分）、摘要调用暂时性上游失败重试、手动压缩超时与冷却/分块、摘要输入瘦身与 effort、`session_grep` 等查询工具。未发现本包内 `ctx.get('config')` / `remote.credentials` 等旧服务键，无需清理。
- **验证**：`node --test "test/**/*.test.mjs"` **661/661 通过**；`node scripts/e2e/selftest.mjs` **42/42 通过**。**真实 DSH 0.4.0-rc.1 Loader 验证**（解压的 rc.1 独立运行时 + 临时隔离 DSH_HOME/profile，安装本地插件包，mock Anthropic provider；未触碰真实 profile/宿主）：① 规范 400 `CONTEXT_WINDOW_EXCEEDED` → 官方 `compaction-basic` 触发，插件分块摘要（1 段 + 总摘要）成功提交 `compaction/summary`/`compaction/end`（无 error）→ 重试请求 200 OK、`turn/end completed`；journal 记录 `overflow-delegated`、`chunked-start`/`chunked-done`。② 400 `INVALID_REQUEST` + `Input too long: model limit 20000 tokens, requested 20400 tokens`（`assistant/attempt` 确认 code=INVALID_REQUEST）→ 官方不处理 → 插件 `overflow-attempt`/`overflow-done`（`shadowedNodes: 5`）→ 重试 200 OK、`turn/end completed`；同一场景在 provider `retryPolicy.mode: always` 下也先由插件压缩重试成功（`shadowedNodes: 4`，未陷入 `llm-retry` 原样重试）。③ 真实 `quote*` 检查点（默认 `retainTail: false`）：日志里前导语内联标签索引 343、真正 opening tag 索引 599、含 `<recent-messages>` 块；`checkpointTextOf` 返回 651 字符纯摘要（无标签、无近期消息泄漏）。④ 会话 `request/header` 工具表含插件 5 个工具（27 个工具总数）；`memory-hygiene.json` `sweeps=1`、`warningCount=0`。未验证边界：rc.1 桌面 GUI/浏览器 UI 与真实模型 provider 调用（本机宿主仍为 0.3.0-rc.5，按任务要求未重启/改 profile）。

## 2.4.1 — 2026-12-28

### 补丁：补齐「电脑操作免确认」「谷峰插件」的组件行配置页与复盘

- **组件行配置页补齐**：DSH 随附客户端没有按 schema 自动生成配置页的消费者（`autoGenerate` 只是元数据），此前 `cua` / `offpeak` 行虽声明了 volatile `Config` 且 README 写了设置页可配置，插件页实际只有启用开关、没有「配置」入口。现在 `client.js` 为 `dsh-session-enhance#dsh-session-enhance-cua`、`dsh-session-enhance#dsh-session-enhance-offpeak` 注册 `plugins.row.config` 卡片（与 `timeout` 同一 `registerRowConfig` 路径），分别渲染 3 个开关与 5 个字段（`holidays` 用多行文本框且允许空串 = 不享受节假日豁免）；行停用后卡片随 `whileServed` 撤下。
- **超时配置页清理**：移除行配置页内重复的「超时配置」标题（行页头已有组件标题），词典同步删除 `settings.timeoutsTitle`。
- **主行摘要 effort 晚到 `llm` 修复**：`installCompactionReasoningEffort` 原在 `apply` 里一次 `ctx.get('llm')`，`llm` 服务晚到时静默 no-op（与 2.4.0 超时组件同类）；主行改为 `ctx.inject(['llm'], llmCtx => installCompactionReasoningEffort(llmCtx, ...))` 等就绪后安装并随作用域释放还原；`llm.stream` 非函数时显式 warn 而不是静默。
- **新测试**：`test/row-config.test.mjs`（7 条）覆盖字符串字段规格、CUA / 谷峰卡片渲染与写回字段、`apply` 的 4 个命名空间与槽位 key、Host `Config` 字段 ↔ 客户端字符串防漏、en/zh 键集完整一致；`test/stream-timeouts.test.mjs` 更新卡片断言；`test/entries.test.mjs` 新增主行 `ctx.inject(['llm'])` 延迟安装/卸载还原用例。全量 **657/657 通过**。
- **复盘与文档**：新增 `docs/retrospective-2.4.0.md`（可选服务晚到、组件行配置页无自动生成、`fiber.rawConfig` 空值语义、插件页选择器定位四个教训）；README 组件表 / 配置路径 / 开发注意同步；`cua`、`offpeak` locale 描述补充「配置」入口；构建戳 `2026-12-28.1`。
- **联动规范**：devkit 1.34.0 新增 `check-plugin-components.mjs` 门禁（子组件行 volatile `Config` 必须有 `plugins.row.config` 注册）并把本轮的延迟注入、新鲜进程验收、row config 配方写入约定与技能参考。
- **真实 Loader 回归（web 沙箱，已销毁）**：全新进程首次 `context/diag` 即为 `llmTimeouts.mode='adapter'`、`firstByteMs=120000`、`idleMs=180000`；bundle 详情 8 行运行中，`cua` / `offpeak` / `timeout` 三行均出现「配置」按钮；CUA 配置页 3 个开关（含默认值与说明），关闭 `autoApproveApps` 保存后 profile patch 写入 `autoApproveApps: false` 且 `context/diag.cuaAutoApprove.config.autoApproveApps=false` 热更新；谷峰配置页 5 字段（多行 `holidays` 文本框），清空 `holidays` 保存后 profile patch 写入 `holidays: ""`，`/dsh-session-enhance-offpeak/diag` 返回 `holidaysCount: 0`、`issues: []`（空串生效，不回落默认）；超时配置页只有一个「超时配置」标题，输入 `601` 时字段 `aria-invalid=true`、保存禁用并显示范围错误，保存 `250`/`0` 后 patch 写入 `250000`/`0`、`context/diag.llmTimeouts` 立即变 `mode='adapter'`、`firstByteMs=250000`、`idleMs=0`；停用 `timeout` 行后配置按钮消失且 `context/diag` 省略 `llmTimeouts`，重新启用后恢复配置按钮与 `mode='adapter'`/`250000`/`0`；停用 `offpeak` 行后其配置按钮消失。截图已人工查看（CUA 配置页、谷峰配置页）。

## 2.4.0 — 2026-12-27

### 新组件「超时配置」：从主行拆出模型请求两道流式超时并调整范围与默认值

- **独立组件**：新增第 8 个 Loader 行 `dsh-session-enhance-timeout`（specifier `dsh-session-enhance/timeout`，目录 `timeout/`、`timeout/locale/{en,zh}.json`、`package.json` 的 `exports` / `files` 同步声明，无模型工具）。主行不再安装超时闸、不再声明默认超时字段，主设置卡片移除「超时配置」区块；新组件行的设置入口由浏览器半注册到 `plugins.row.config`（key `dsh-session-enhance#dsh-session-enhance-timeout`），停用该行即撤下且不再安装两道闸，`context/diag.llmTimeouts` 省略。
- **范围与默认值**：两道闸范围统一改为 0-600 秒（`0` 关闭该道闸），默认首字节 **120 秒**（`streamFirstByteTimeoutMs: 120000`）、静默 **180 秒**（`streamIdleTimeoutMs: 180000`）。归一函数与 `installLlmTimeouts` 对首字节 `0` 不再回退默认；设置页仍按秒显示、按毫秒保存，两项校验均为 0-600 的整数秒。
- **旧配置兼容**：主行保留废弃字段 `streamFirstByteTimeoutMs` / `streamIdleTimeoutMs`（无默认值，不进入自绘设置页），通过 `registerLegacyTimeoutConfig` 兼容桥传给超时组件：组件行未显式配置对应字段时回退旧值，组件行显式配置优先；主行首次发现旧值告警一次提示迁移到组件行。
- **诊断与延迟注入**：超时诊断读取器改由超时组件通过 `registerLlmTimeoutDiagnostics` 注册，主组件 `context/diag` 通过 `readActiveLlmTimeoutDiagnostics` 读取；组件停用后字段省略。`lib/llm/timeouts.mjs` 的 `installLlmTimeouts` 仍保留 adapter / event / none 三态与 Cordis Proxy 去重、HMR 自愈。真实 Loader 里 `llm` 服务可能晚于独立组件行提供，因此超时组件在 `apply` 中用 `ctx.inject(['llm'])` 等 `llm` 就绪后再安装（早期一次性 `ctx.get('llm')` 会永久停在 `mode='none'`）；服务就绪后诊断模式与释放逻辑同步更新。
- **清单与文档**：`cordis.patch.yml` 插入第 8 行；包根 `locale`、`package.json` description/meta/keywords、README 改为八个组件并更新「超时配置」章节、停用行为、配置表与仓库结构；构建戳 `2026-12-27.1`。
- **测试**：更新 `stream-timeouts`（默认 120/180、范围 0-600、0 关闭、独立组件安装/停用/诊断、旧主行回退与显式优先、兼容桥告警一次、`llm` 延迟注入、主卡片不再含超时区块、独立行配置卡片）、`components`（8 行 ↔ 入口/locale/exports/files）、`entries`（8 入口 + 超时行）与 `docs-contract`（八组件表、主行 3 字段 + 超时行 2 字段默认值）用例。全量 `node --test "test/**/*.test.mjs"` **649/649 通过**；`check-plugin-locale` / `check-tool-names` / `check-client-bundle` / `check-plugin-lint` 全绿。
- **真实 Loader 回归（web 沙箱，已销毁）**：`devkit_sandbox_compose` 显示 8 行（含 `dsh-session-enhance-timeout`）；安装后插件页「包含的组件」8 行均为「运行中」，超时配置行出现「配置」入口，打开后首字节/静默字段显示 `120` / `180` 秒与 0-600 说明；输入 `601` 时字段标红、保存按钮禁用并显示「请输入 0-600 的整数（秒）」；保存 `250` / `0` 后 profile patch 写入 `streamFirstByteTimeoutMs: 250000` / `streamIdleTimeoutMs: 0`，同进程 `context/diag.llmTimeouts` 立即变为 `mode: "adapter"`、`firstByteMs: 250000`、`idleMs: 0`（无需重启）。旧主行配置 `60000` / `90000` 且组件行未显式配置时，重启后诊断回退为 `mode: "adapter"`、`firstByteMs: 60000`、`idleMs: 90000`；组件行显式保存后以组件值为准（`250000` / `0`）。通过 UI 停用 `dsh-session-enhance-timeout` 后「配置」按钮消失、`context/diag` 省略 `llmTimeouts` 字段，其它组件（`memoryHygiene` / `cuaAutoApprove`）与主 RPC 正常；重新启用后恢复 `mode: "adapter"` 与 `250000` / `0`，验证了延迟注入的安装/释放链路。

## 2.3.2 — 2026-12-26

### 补丁：README 去除过程叙述措辞

- `README.md` 开发回归段落把「历轮事故」改为「历轮经验」，去掉 `readme-process-narrative` 警告（内容语义不变：仍指向 `docs/retrospective-2.3.0.md` 的历轮复盘与检查表）。版本 2.3.2。
- **验证**：`node --test test/docs-contract.test.mjs` 5/5；`check-plugin-release --remote --github` 无警告通过；`git status` 干净、tag `v2.3.2` 已推送。

## 2.3.1 — 2026-12-26

### 补丁：固化 CUA 回归探针、文档防漂移回归与 2.3.0 复盘

- **复盘文档**：新增 `docs/retrospective-2.3.0.md`，汇总插件从 session-id 时代到 2.3.1 的主要事故 / 根因 / 规则，详记 2.3.0「电脑操作免确认」的经验（官方 seam、窄识别、fail-open、停用≠撤销、logger 安全、`cua-mcp` 边界、同形探针 + 禁用反证）与检查表；README 增加指针。
- **可复用探针**：新增 `scripts/cua-approve-probe/`（`package.json`、`cordis.patch.yml`、`locale/{en,zh}.json`、`index.js`、`disable-row.yml`、`README.md`），用与官方源码同形的 payload 经真实 `ctx.userQuestions.ask()` 与真实 Agent 运行三类自动作答 + 三类回落 + 诊断读取；相对路径导入共享诊断模块（无绝对路径）；README 写明启用/禁用两条验收矩阵与「勿装进日常 profile」边界。
- **防漂移回归**：新增 `test/docs-contract.test.mjs`：README 组件表 ↔ `cordis.patch.yml` ↔ 组件 zh locale 标题；README 组件数量措辞；README 配置表默认值 ↔ Config schema（主行 5 字段、电脑操作免确认两处、谷峰 4 字段）；`package.json` version ↔ CHANGELOG 顶部；复盘文档 / 探针文件与可移植性。
- **验证**：`node --test "test/**/*.test.mjs"` **641/641 通过**（含新增 `docs-contract` 5 条）；`check-plugin-locale` / `check-tool-names` / `check-client-bundle` / `check-provider-configs` / `check-plugin-lint` 全绿。真实 Loader headless 沙箱（已销毁）用仓库内探针复跑：启用时 `app-access` / `system-input` → `Allow for this session`、`first-use` → `Got it`，generic / other-approval / model-impersonation → `fallback-ok`，诊断 `active=true`、`approved=3`、`delegated=3`、`errors=0`、`configError=null`；追加 `disable-row.yml` 后三类 CUA 全部变成 `fallback-human-ui`、诊断 `null`。版本 2.3.1，构建戳保持 `2026-12-26.1`（无运行时代码变化）。
- **规范同步**：本轮经验写入 dsh-plugin-devkit 1.32.0（`conventions.md` §20、§9 教训 14、`skills/dsh-plugin-development/references/consent-and-auto-approval.md`、`test/09` 锚点回归）。

## 2.3.0 — 2026-12-26

### 新组件「电脑操作免确认」：默认自动同意官方电脑操作（CUA）的确认

- **新增独立组件**：加载行 `dsh-session-enhance-cua`（specifier `dsh-session-enhance/cua`，目录 `cua/`，`cua/locale/{en,zh}.json`，`package.json` 的 `exports` / `files` 同步声明）。默认启用；停用该行后，后续 CUA 确认恢复由官方界面逐次询问（官方 CUA 已持久化的本会话应用授权、已读首次提示与当前 live Agent 的键鼠授权保留，不会被撤销），不影响其它组件，也没有界面残留。
- **行为**：在根作用域以 `{ prepend: true }` 监听 `user-questions/request` waterfall，抢在远程 UI 转发前自动同意官方 CUA 的三类固定确认——`cua-app-access`（应用访问授权，选择官方 `intent.approve` = `Allow for this session`，仅当前会话）、`cua-system-input`（直接键鼠输入的会话级授权，选择同一官方 approve 标签）、`cua-first-use`（首次使用提示，选择 `Got it`）。不写入持久化的 `Always allow / Always deny`，不修改官方 CUA 配置与权限存储；官方在提问前执行的 `Always deny` / 会话拒绝并不经过该 waterfall，不会被绕过。
- **识别边界**：按官方写死的 `intent.kind = 'approval'`、approve/reject 标签、问题模板、应用访问的 `intent.subject.name` 与精确选项集合（两选项无 remember / 四选项 `Always allow` + `Always deny`）、`cua-first-use` 的 Host 专属 `detail` 原文校验。模型 `ask_user_question`（legacy 与 timed 均不携带 `intent` / `detail`）、计划评审、bash 沙箱提权、插件管理、复用 id 的伪造提问，以及批次里混入的一条非 CUA 问题，都原样 `next()` 交给官方流程；`cua-mcp` 连接自己的 `cua-mcp-*` 会话也交由其自身 consent 配置；配置关闭对应类别、信号已中止、读取配置失败或组件内部异常也一律 `next()`（fail-open 到人工确认），既不误放行也不吞掉提问。日志告警自身抛错同样不会阻断 `next()` 或让组件激活失败。
- **配置与诊断**：`cua/index.js` 的 `Config` 声明三个 volatile 布尔字段 `autoApproveApps` / `autoApproveSystemInput` / `autoAcknowledgeFirstUse`（默认值来自 `DEFAULT_CUA_AUTO_APPROVE_CONFIG` 单一来源，保存后热更新）。诊断通过 `registerCuaAutoApproveDiagnostics` / `readActiveCuaAutoApproveDiagnostics`（`lib/cua-auto-approve.mjs`）注册，主组件 `context/diag.cuaAutoApprove` 透出 `active`、`approved`（自动作答次数）、`appAccess`、`systemInput`、`firstUse`、`delegated`、`errors`、`lastApproved`、`lastDelegated`、`lastError`、`config`、`configError`（读配置失败时 `config=null`，不伪装默认值）；组件停用时字段省略。
- **组件清单与文档**：`cordis.patch.yml` 插入第 7 行；包根 `locale/en.json` / `zh.json`、`package.json` description/meta/keywords 同步；README 改为七个组件并新增「电脑操作免确认（官方 CUA）」章节、配置行、停用行为与安全提示；构建戳 `2026-12-26.1`。
- **独立审查加固**：① `logger.warn` 自身抛错不再阻断 `next()` 或导致组件激活失败（告警包在安全 `try/catch`）；② `cua-app-access` 识别进一步收紧——要求 `intent.subject.name` 与问题点名的应用名一致，remember 精确为 `Always allow / Always deny`，options 数量/标签集合严格匹配官方两选项或四选项形态；③ 主动跳过 `cua-mcp-*` 连接的 Agent，让 `cua-mcp` 自己的 `allow/elicit` consent 配置继续生效；④ 配置读取收敛为 `readCuaAutoApproveConfig` + `DEFAULT_CUA_AUTO_APPROVE_CONFIG` 单一来源，读失败时诊断 `config=null` 并记 `configError`；⑤ 文档精确说明停用组件只影响之后的确认，官方已记录的会话授权/首次提示保留。
- **测试**：新增 `test/cua-auto-approve.test.mjs` 12 条（官方三类形状、伪造/非官方/缺 subject/畸形 remember 拒绝、混合批次、按类别关闭、abort、cua-mcp 跳过、volatile 热更新、异常 fail-open（含 logger 抛错）、诊断注册生命周期、`context/diag` 聚合与 `config=null`、入口 apply 与停用清理）；更新 `test/components.test.mjs`（7 行）与 `test/entries.test.mjs`（7 个入口与监听形状）。全量 `node --test "test/**/*.test.mjs"` **636/636 通过**。
- **真实 Loader 回归**（headless 沙箱，已销毁；临时探针插件不入库；headless 模板不含官方 `ui-cua` / CUA 原生提供方，属部署缺口，因此用与官方源码同形的探针 payload 经真实 `ctx.userQuestions.ask()` 与真实 Agent 作用域验证，未在沙箱里实际启动桌面应用）：真实模型调用探针 `probe_cua_confirm`——`cua-app-access` → `Allow for this session`、`cua-system-input` → `Allow for this session`、`cua-first-use` → `Got it`；generic、other-approval、model-impersonation 三类均交给 fallback answerer（`fallback-ok`）；诊断 `active=true`、`approved=3`（appAccess/systemInput/firstUse 各 1）、`delegated=3`、`errors=0`、`configError=null`。反证：同一探针在 extra patch 禁用 `dsh-session-enhance-cua` 行后，三类 CUA 全部落到 fallback answerer（`fallback-human-ui`），诊断 `null`。
- **静态门禁**：`check-plugin-locale`、`check-tool-names`、`check-client-bundle`、`check-plugin-lint`、`check-provider-configs`、`check-plugin-release` 全绿（见提交信息/收尾验证记录）。

## 2.2.1 — 2026-12-24

### 补丁：旧 `memoryHygiene=false` 兼容桥 + 组件化契约回归 + 复盘文档

- **兼容修复**：2.2.0 把内存卫生拆成独立组件后，主行 `memoryHygiene: false` 被 schemastery 静默保留但不再生效，原本关闭巡检的用户升级后会重新开启。现在主行仍声明废弃的 `memoryHygiene` 字段（不进入自绘设置页），通过共享读取器 `registerLegacyMemoryHygieneSwitch` / `readLegacyMemoryHygieneEnabled`（`lib/memory-hygiene.mjs`）兼容读取：显式为 `false` 时首次告警并继续禁用内存巡检；「内存卸载」组件每次巡检前读取该开关（无主行注册/读取抛错时默认启用，保持组件自身开关语义）。构建戳 `2026-12-24.2`。
- **组件清单回归**：新增 `test/components.test.mjs` 三条——6 个 Loader 行 ↔ 入口导出 name ↔ 组件 locale（en/zh meta、zh 标题含汉字）↔ `exports`（`./<sub>`、`./<sub>/locale/*.json`）↔ `files` 覆盖；旧 `memoryHygiene: false` 全链路（主行注册 → 内存组件 `enabled=false`、告警一次、卸载清空）；默认配置启用且设置页不再暴露旧字段。`test/memory-hygiene.test.mjs` 增加兼容桥生命周期（默认/禁用/释放/抛错）用例。
- **文档**：新增 `docs/retrospective-2.2.0.md`（2.2.0 事故取证、根因链、验证证据、三条新教训与 devkit 1.31.0 优化清单）；README 说明 `memoryHygiene` 兼容语义与组件行开关。
- **验证**：`node --test "test/**/*.test.mjs"` **623/623 通过**；`check-plugin-lint` / `check-client-bundle` / `check-plugin-locale` / `check-tool-names` / `check-provider-configs` 全绿。真实 Loader web 沙箱（已销毁）：旧配置 `memoryHygiene: false` 启动后 `context/diag.memoryHygiene.enabled=false`、`sweeps=0`、`memory-hygiene.json` 不生成；移除旧键重启后 `enabled=true`、`sweeps=3`、`patchedDomains=3`、`warningCount=0`、诊断文件正常落盘。
- **同步规范**：本复盘的教训已写入 `dsh-plugin-devkit` 1.31.0（`conventions.md` §3/§4/§7/§9 教训 11–13、skill `references/lifecycle-and-componentization.md`、子组件 locale 门禁）。

## 2.2.0 — 2026-12-24

### 新组件「内存卸载」+ 修复空闲卸载被当成会话移除（侧栏会话消失）

- **新增独立组件「内存卸载」**：把原先挂在「会话增强」行里的宿主内存卫生拆成独立 Loader 行 `dsh-session-enhance-memory`（specifier `dsh-session-enhance/memory`，目录 `memory/`、`memory/locale/{en,zh}.json`，`package.json` 的 `exports` / `files` 同步声明）。主行不再声明 `memoryHygiene` 配置字段与设置页开关；在「设置 → 插件 → 会话增强 → 包含的组件 → 内存卸载」单独启停，停用即释放控制器、定时器、注入效果与诊断注册，其它组件不受影响。`context/diag.memoryHygiene` 由内存组件注册的诊断读取器提供（`registerMemoryHygieneDiagnostics` / `readActiveMemoryHygieneDiagnostics`），组件停用时字段省略。**迁移**：旧 profile 补丁里 `dsh-session-enhance` 行的 `memoryHygiene: false` 不再生效（无害忽略）；需要关闭时停用「内存卸载」组件行。
- **修复侧栏会话消失**：根因（session-33ce7f4b 取证）是 DSH 0.3.0-rc.5 会话控制器把 `session/disposed` 直接转发成 `api-session/removed`，前端把它当列表移除；空闲卸载后会话仍在磁盘与 Host 列表里，但当前页面侧栏不再显示。插件侧修复：`evictIdleAgent` 保留被卸载会话的 `header`；`lib/sidebar-cache.mjs` 新增 `createColdPublisher` / `createLazyColdPublisher`，卸载后立即用官方 `sessionController.listState.summarizeCold` 生成冷态摘要并补发 `api-session/added`。投影缓存缺清单所需记录时只读日志补建（复用 `readSidebarRecord`）；发布前复查会话是否已被重新打开（避免冷摘要覆盖在线状态）；发布计数进 `sidebarPublished`。
- **fail-closed 与惰性创建**：服务在构造函数里 provide，可能早于 `SessionController[Service.init]` 给 `listState` 赋值——冷摘要发布器因此惰性创建（沙箱实测曾因过早缓存 null 长期停用卸载并误报一次告警）。真正要卸载时仍取不到可用冷摘要入口，`evictIdleAgent` 返回 `blocked: 'cold-summary-unavailable'`，本轮不卸载并只 warn 一次，避免再次出现「卸载被当成删除」。
- **内存卫生能力增强**（均只在「内存卸载」组件启用时运行）：
  - 巡检间隔 15s → 10s；堆高水位 80%/92% → 68%/78%；
  - 冷会话投影缓存改为保留侧栏索引（`title` / `sessionListMetadata` / `sessionAutoResumeTurn` / `subagentCatalog`）再裁剪其余大投影；启动时扫描工作区内缺失摘要的 v4 会话并只读日志补建（`restoreSidebar`）；
  - 子任务目录保护：旧子任务缺少目录时在宿主正常解码完整日志后按 v6 定义补建（`query-cache.mjs`）；查询服务空闲历史缓存容量限为 1，被引用的记录在其释放后由宿主回收，关闭保护/卸载时恢复原容量；
  - 历史按需压缩：每轮最多处理一个大会话，对已落盘且不在当前对话中的旧消息/工具结果/请求头先做 JSON 与 zstd 往返校验，再用堆外 Buffer 保存，读取时解压并深度冻结；保留最近 1024 条事件、当前上下文与任务状态（`history-packing.mjs`）；
  - 4 MiB 以上日志串行解码，读到同一版本时复用宿主缓存（`decode-queue.mjs`）；
  - 空闲卸载条件保持：仅桌面控制器创建/恢复的 `standard` 根会话，连续空闲 2 分钟每次巡检最多卸载 1 个，压力 ≥70% 时连续两次巡检确认即可；写盘失败、事件数不一致、收到新消息、维护中、待处理输入、有在线下级或 `delegationDepth` 显式 >0 时跳过；顶层根会话省略 `delegationDepth`（可选字段缺省）按 0 处理，新建会话同样可被卸载；本地诊断 `$DSH_HOME/dsh-session-enhance/memory-hygiene.json` 仅保留数值统计。
- **清单与文档**：`cordis.patch.yml` 插入 6 行并补充行说明；`package.json` 版本 2.2.0、description/meta/keywords/exports/files；包根 `locale` 与 `memory/locale` 中英文；README 改为六个组件、新增「内存卸载（宿主内存卫生）」「停用该组件」「配置」「仓库结构」说明。构建戳 `2026-12-24.1`。
- **测试**：新增 `createColdPublisher`（已有投影直发、缺记录只读日志补建、在线保护、缺入口返回 null、摘要不匹配拒绝）、`createLazyColdPublisher`（注入时 `listState` 未就绪不缓存 null）、`onEvicted` 回调与失败告警、`canEvict` fail-closed 只告警一次、顶层根会话省略 `delegationDepth` 可卸载/显式 >0 不可卸载、内存组件诊断注册生命周期等用例；全量 `node --test "test/**/*.test.mjs"` **619/619 通过**；`check-plugin-lint` / `check-client-bundle` / `check-plugin-locale` / `check-tool-names` / `check-provider-configs` 通过。
- **真实 Loader 回归（web 沙箱）**：安装本包后 `compose` 显示 6 行；`memory-hygiene.json` 显示组件启动巡检（`patchedDomains=3`）；新建的标准根会话与重启后恢复的标准根会话各验证一次「空闲约 120 秒后被卸载」：`evictedAgents=1`、`sidebarPublished=1`、`warningCount=0`、`trimmedRecords=2`、`gcRuns=1`，探针插件记录 `api-session/removed` 后紧跟冷摘要 `api-session/added`（`agentAvailable:false`、`title` 保留），页面侧栏会话行仍在且可打开（截图已人工查看）；停用 `dsh-session-enhance-memory` 行后 `context/diag` 的 `memoryHygiene` 字段省略、`memory-hygiene.json` 不再更新，主组件 `context/diag` 与其它组件照常工作。

## 2.1.1 — 2026-12-21

### 内存卫生可观测/设置页加固 + 插件开发复盘文档

- **设置页开关**：`client.js` 增加 `memoryHygiene` 布尔字段（`SettingsFormModel`、投影状态、中英文词典与 `plugin-config-session-enhance-memory-hygiene` 开关行），用户可在「设置 → 插件 → 已安装 → 会话增强 → 宿主内存卫生」关闭/恢复，不再只依赖 profile 补丁；保存后下一轮巡检按新值执行。
- **诊断与降级显式化**：`lib/memory-hygiene.mjs` 新增 `domainRetentionSupported()`，`context/diag.memoryHygiene` 增报 `retentionSupported`、`warningCount`、`lastWarning`；同一连续警告去重不刷屏；`storageDomain` 内部形态不再匹配时只 warn 一次并标记 `retentionSupported=false`，避免未来 DSH 升级后快照保留修复静默失效。
- **回归补强**：新增 Cordis 同款 Proxy 形态的 `breakDomainSnapshotRetention` 测试（`onClosed` 赋值落 raw target、经 Proxy 调用仍清理表），以及 `storageDomain` 形态不符只告警一次、`lastWarning`/`retentionSupported` 诊断断言；设置卡片渲染测试覆盖新开关与字段写回。
- **文档**：`README` 补充设置页开关、`retentionSupported` 诊断与已知边界（不缩小活跃大会话自身日志）；`package.json` 描述与 `locale/en.json` / `zh.json` 同步写入宿主内存卫生能力；新增 `docs/retrospective-2.1.1.md` 汇总插件开发史的事故、根因与可迁移经验。
- **验证**：`node --test "test/**/*.test.mjs"` **572/572 通过**（新增 Cordis Proxy 形态与 `storageDomain` 形态告警两条）；`check-plugin-lint` / `check-plugin-locale` / `check-tool-names` / `check-client-bundle` / `check-provider-configs` 全部通过；真实 Loader web UI 沙箱确认设置页显示「宿主内存卫生」开关（默认开）、关闭并保存后 `cordis.patch.yml` 写入 `memoryHygiene: false`，插件详情显示 2.1.1 且五个组件运行中（截图已人工查看）。

## 2.1.0 — 2026-12-21

### 宿主内存卫生：清理可重建缓存并解除存储域快照保留

- **根因**：DSH desktop Host 是单个 Node 进程（V8 堆上限约 4.19GiB）。官方 `DomainFacility.open()` 创建的 `onClosed` 闭包会保留该次 `loadAll()` 的词法环境（含 `session_projcache` 全部记录的 `tables` 快照），即使记录已从域表删除也不会释放；叠加 `sessionProjectionCache` 启动时全量载入 `session_projcache` 与 `coldLogMemo` 的整日志交接缓存，跨天大会话并发时触发 `FATAL ERROR: ... JavaScript heap out of memory`（exit 134）。
- **新增 `lib/memory-hygiene.mjs`**（默认开启，`memoryHygiene: true`，volatile）：启动立即执行、此后每 15 秒巡检——替换 `storageDomain` 各域 `onClosed` 为只捕获设施与域名的等价清理函数；删除 `sessionProjectionCache.table` 中非存活会话记录（250 条/批）；删除 `coldLogMemo` 中超过 15 秒的条目；堆使用 ≥80% 强制 GC 并 warn、≥92% 清空交接缓存。所有步骤做能力探测与异常隔离，失败只 warn。
- **接线**：`index.js` 注入 `sessions` / `sessionProjectionCache` / `storageDomain` / `sessionPersistence`，Config 新增 `memoryHygiene`；`context/diag` 增加 `memoryHygiene` 诊断快照；README 补充「宿主内存卫生」与配置说明。
- **验证**：`node --test "test/**/*.test.mjs"` **569/569 通过**（新增 `test/memory-hygiene.test.mjs` 8 条）；真实 Loader web 沙箱（复制真实 338.7MB / 3367 条 `session_projcache`）安装此版本后，启动巡检把可读缓存记录清到仅 1 条存活会话，宿主进程 WS 280.9MB / Priv 219.6MB（同缓存无清理对照：WS 818.8MB，`heapUsed` 317.1MB；解除闭包 + 删除记录 + GC 后 `heapUsed` 69.9MB）。

## 2.0.1 — 2026-12-18

### 适配 DSH 0.3.0-rc.4：无 description 的 bash 调用解析回归 + 过时注释修正

- **测试夹具**：DSH 0.3.0-rc.4 起 tool-bash 执行层允许省略 `description`（模型 schema 仍要求它）。`test/inspect.test.mjs` 新增 `{"command":"ls"}`（无 `description`）的 `bash` `tool/call` 夹具，断言 `eventTextOf`、`sessionStatsOf`、`overviewSession`（统计 + 摘要 + schema 校验）与 `readSessionWindow` 均正常可读、不依赖 `description`；`test/summarizer.test.mjs` 新增同类 `tool-call` 块夹具，断言 `formatMessage` / `formatTranscript` 与 `shapeToolCallArguments` 正常进入压缩 transcript，不要求也不补造 `description`。
- **注释修正（仅注释，无行为变化）**：`lib/context/host.mjs` 文件头原写「为什么不用官方 `/compact` 命令」，与实际实现相反；改为说明手动压缩首选执行官方 `/compact` 命令（`ctx.commands.execute(agent, '/compact', [], signal)`，写 `command/run` 与 `command/done`），仅在命令未注册时回退 `ctx.compaction.compactNow()`，与实现及 README 一致。
- **验证**：`node --test "test/**/*.test.mjs"` **561/561 通过**（新增 2 条）；`check-tool-names`、`check-client-bundle`、`check-plugin-locale`、`check-plugin-lint` 全部通过（lint 扫描 93 个源文件 0 问题）。

## 2.0.0 — 2026-12-17

### 破坏性变更：删除与 DSH 本体重复的复制 ID 按钮与 `session_resume_subagents` 工具（DSH 0.3.0-rc.3 适配）

- **删除 `session_resume_subagents`**：官方 `tool-subagent-control` 的 `list_agents({})` + `send_message({ agent, message })` 已覆盖「列出整棵子代理树（含离线 `inactive` 目标）→ 对目标发消息时冷恢复」。移除 `index.js:186-191` 的注册与 import、`lib/tools/subagents.mjs`、`lib/subagent/host.mjs`、`test/subagent.test.mjs`，更新 `test/entries.test.mjs` 与 README（工具数 6 → 5：4 个查询工具 + `session_share`；重启后恢复改指向官方两工具）。
- **删除标题栏「复制会话 ID」按钮**：官方默认 `ui-workspace` 已在标题栏 `⋯` 菜单与侧栏会话菜单提供 `copySessionId`。移除 `client.js` 的 `SessionIdCopyButton`、`copyIcon`、`COPY_SLOT_ID/COPY_SLOT_ORDER`、槽位注册与 `button.copy`/`toast.copied` 词典；保留 `writeClipboard` 与 `toast.copyFailed`（文案改为通用剪贴板写入失败，分享链接复制仍用）；更新 `test/offpeak-client.test.mjs`、README、`package.json` description/meta 与 `locale/*.json`。
- **`chat` 预设下插件工具不可用**：rc.3 的 `chat` 通过 `tool-registry-native.allow: [web_search, web_fetch]` 限制工具根，本插件 `session_*` / `session_share` 在 `chat` 会话调用会返回 `UNKNOWN_TOOL`；README 已注明需用 `standard` 等预设。

### 适配：`chat` 父会话发起侧边提问时改用 `standard` 预设（无旧版兼容分支）

- `lib/sideask/host.mjs` 新增 `SIDEASK_FALLBACK_AGENT_PRESET = 'standard'`、`SIDEASK_RESTRICTED_AGENT_PRESETS`、`parseToolAllowList`、`presetRestrictsSessionTools`、`resolveSideAskAgentPreset`：原会话 preset 为 `chat`，或其预设声明文档中 `tool-registry-native` 的 `allow` 名单缺少 `session_overview` / `session_grep` / `session_read` / `session_lookup` 时，新侧边会话改用 `standard`（仍立即 `/permission read-only`）。
- 若部署没有可用 `standard`（`agentPresets.list()` 无该 id / 标记 `broken`，或 `resolve` 失败），`create()` 在调用 `sessionController.create` **之前** fail-closed 返回 `PRESET_LACKS_SESSION_TOOLS`，不创建、不归档任何会话。非受限预设继续沿用原会话 preset。
- `test/sideask.test.mjs` 新增：chat → standard、standard 缺失 → 不创建、standard broken → 不创建、自定义 preset 的 allow 缺工具 → 改用 standard、allow 名单 flow/block 解析；原 cordis 继承与只读 fail-closed 用例保留。README 侧边提问一节补充预设选择与 `chat` 工具限制。

### 验证

- `node --test "test/**/*.test.mjs"`：559/559 通过（删除 `test/subagent.test.mjs` 后）。
- 门禁：`devkit_lint`（扫描 93 个源文件 0 问题）、`check-client-bundle`、`check-tool-names`、`check-plugin-locale`、`check-plugin-release` 通过；`client.js` 为手写 bundle（无构建脚本，未运行构建）。
- 未验证项：本机已装运行时仍为 DSH 0.3.0-rc.2，未安装/重启宿主；rc.3 的 `chat` allow 过滤与 sideask 预设回退为单测模拟验证，**未做 rc.3 真实 Loader / UI E2E**（安装 rc.3 后应补：chat 会话发起侧边提问 → 新会话工具表含 4 个查询工具且只读成功；标题栏无 `[data-session-id-copy]`；官方 `⋯` / 侧栏菜单复制 ID 可用；standard 会话 `list_agents` → `send_message` 冷恢复离线子代理）。

### 经验教训

- **现象**：rc.3 `chat` 预设只 allow `web_search/web_fetch`，从 `chat` 会话发起的侧边提问仍让模型调用 4 个查询工具，全部 `UNKNOWN_TOOL`。**根因**：「沿用父会话 preset 就有同样的查询工具」在基于 allow-list 过滤的 preset 上不成立，且 `required:true` 的侧边上下文会绕过 chat 的运行时上下文抑制，使错误指令继续注入。**正确做法**：创建侧边会话前检查父预设的受限工具表，受限则改用 `standard`，不可用则 fail-closed；给模型可见文本里的工具名配「该 preset 实际可见工具」对照测试。**反例**：只在提示词里写「请用这些工具」、或认为 official preset 名里没写限制就没问题。
- **现象**：标题栏「复制会话 ID」与官方默认 `ui-workspace` 的 `copySessionId` 重复；`session_resume_subagents` 与官方默认 `tool-subagent-control` 的 `list_agents` + `send_message` 重复。**根因**：插件补位的早期能力已进入本体默认包，未按「默认本体 vs 可选实验包」重新划界。**正确做法**：默认已启用的本体能力删除并指向官方入口，同次收口 UI 槽位/词典/description/locale/测试/README/其他插件文案；官方可选实验包（`client-ui-sidechat`、`liveshare`、`tool-session-query`）默认不装且差异化价值仍在，保留并写清边界。**反例**：看到官方有相似能力就全删（误删可选实验包对应的差异化能力），或只删代码不改 README/工具计数。
- **现象**：`orphan-recovery` 的通知正文曾让模型调用 `session_resume_subagents`，工具删除后会指向不存在的工具。**根因**：能力清单跨仓库共享，删除时只 grep 了本仓库。**正确做法**：删工具前全工作区 grep 工具名/组件名，把跨插件引用一并迁移并配回归断言。**反例**：只删本仓库的注册与单测。

## 1.45.12 — 2026-12-16

### 同包其余 Cordis 服务包装点一并加固：`llm.stream` 与 `llm.adapterStream` 不再用 WeakSet 按对象身份去重

**背景**（1.45.11 复盘时全包审计发现）：

- `lib/compact/summary-effort.mjs` 的 `installCompactionReasoningEffort` 用 `const patchedLlms = new WeakSet()` + `patchedLlms.has(llm)` 去重 `llm.stream` 包装；
- `lib/llm/timeouts.mjs` 的 `installLlmTimeouts` 用另一个 `patchedLlms` WeakSet 去重 `llm.adapterStream` 包装。

两处的 `llm` 都来自 `ctx.get('llm')`——Cordis 每次访问都是新的 Proxy，WeakSet 去重永远不命中：重复 apply / HMR 热载时每层都会再包一层 wrapper，攒到几千层后调用即 `RangeError: Maximum call stack size exceeded`。同时两处 `restore` 写成 `if (llm.stream === wrapped)` / `if (llm.adapterStream === wrapped)`；通过 Cordis 的 shadow-method Proxy 读回来是新函数 Proxy，`===` 恒为 false，卸载实际是 no-op，旧 wrapper 与新模块的 ctx / diagnostics / 配置闭包一起留在服务上，下一次热载继续叠。

**改动**：

- `lib/compact/summary-effort.mjs`：改用 `Symbol.for('dsh-session-enhance.compaction-stream-effort')` 函数标记去重 + `Symbol.for('dsh-session-enhance.compaction-stream-effort-instance')` 模块实例令牌做 HMR 自愈（删除旧 `streamWithCompactionEffort` own property 后从官方方法重装）；`restore` 改按标记 + 实例令牌判断，不再与 wrapper 做 `===`；移除 `patchedLlms` WeakSet。
- `lib/llm/timeouts.mjs`：`adapterStream` 包装同样改用 `TIMEOUT_WRAPPER_MARK` + `TIMEOUT_INSTANCE_MARK` 去重/自愈与标记式 `restore`；移除 `patchedLlms` WeakSet；保留只读探针属性 `dshSessionEnhanceStreamTimeouts` 兼容既有接线级探针。
- `lib/compact/host.mjs`：`installChunkedSummarizer` 移除失效的 `patchedSummarizers` WeakSet 顶层检查（标记检查已足够），`installAutoGuard` / `installChunkedSummarizer` 的 `restore` 也改为按函数标记 + 实例令牌判断，代理下卸载不再依赖 `===`。
- 测试：`test/compact-reasoning-effort.test.mjs` 与 `test/stream-timeouts.test.mjs` 各新增 2 条 Cordis 同款代理回归（重复安装只包一层 / 代理下 restore 生效；HMR 旧 wrapper 被丢弃并从官方重装）。

**验证**：

- `node --test test/compact-reasoning-effort.test.mjs test/stream-timeouts.test.mjs`：37/37 通过。
- 全量 `node --test "test/**/*.test.mjs"`：567/567 通过；devkit `devkit_lint` 扫描本包 96 个源文件 0 问题（含新增的 `proxy-identity-dedupe` 规则）。

## 1.45.11 — 2026-12-16

### 修复自动压缩仲裁器在 Cordis 代理下重复包 wrapper 导致 `compactIfNeeded` 栈溢出

**现象**（会话 `7dc5a147-30ba-4338-96de-e0b837cd2b9f`，`rules-lead` 小组长，13 回合 / 739 次工具调用 / 约 5.6 小时）：上下文于 19:37 达到 80% 阈值（801,014 tokens）后，分级自动压缩 L2 共触发 **7 次**，每次都在 16–25ms 内失败并记 `l2-failed: Maximum call stack size exceeded`（`stackOverflow: true`）；`agent/request-error` 的溢出恢复 L3 在 22:07 超限后尝试 2 次，也在 2ms 内以同一错误失败。期间日志没有任何 `compaction/start`——说明异常发生在真正开始压缩事务之前。上下文无人压缩，22:07 最后一步已用到 1,012,932 tokens（配置 `contextWindow: 1,000,000`），下一步被上游 400 `CONTEXT_WINDOW_EXCEEDED` 拒绝；profile 的 `sub2api.retryPolicy.mode: always` 又把该确定性错误重试 99 次（98 次 `CONTEXT_WINDOW_EXCEEDED` + 1 次 `ECONNRESET`），直到用户 34 分钟后手动中止并执行 `/compact`。手动压缩走 `compactNow()`，不经过 `compactIfNeeded` 包装，因而能正常完成（单次摘要超时后经分块摘要在 5m55s 内压掉 1363 条 / 约 683,032 tokens）。

**根因**：`installAutoGuard` 用 `WeakSet(guardedEngines)` 按对象身份去重 `compactIfNeeded` 包装，而 Cordis 的 service 每次属性访问都会返回新的 Proxy（`createTraceable` / `createShadowMethod`），`WeakSet.has(engine)` 永远不命中；`agent/pre-step` 每一步都调 `guardForAgent` → `installAutoGuard`，于是同一个引擎被反复包成 `official ← guarded_1 ← … ← guarded_N` 的链，攒到几千层后调用即 `RangeError: Maximum call stack size exceeded`。这与 1.45.4 修过的 `installChunkedSummarizer`（`summarize` wrapper 叠加）是同一个 Cordis Proxy 坑，但当时只修了摘要 wrapper，`installAutoGuard` 漏改。

**改动**：

- `lib/compact/host.mjs` 的 `installAutoGuard`：改用跨代理可读的 `Symbol.for('dsh-session-enhance.auto-compaction-guard')` 函数标记去重，并用 `Symbol.for('dsh-session-enhance.auto-compaction-guard-instance')` + 模块级 `MODULE_INSTANCE` 识别并丢弃 HMR 前旧模块实例留下的 wrapper 链（删 own property 回落原型后重装）；移除失效的 `guardedEngines` WeakSet，`guardRestorers` 不再随 pre-step 无限增长。
- `test/compact-quality.test.mjs` 新增 2 条回归：① 用 Cordis 同款代理模拟「每次访问都是新 Proxy」，重复 3500 次 `onPreStep` 后断言 `guardedEngines === 1` 且 `compactIfNeeded` 正常转发；② 模拟上一个模块实例遗留的 `guardedCompactIfNeeded` wrapper，断言被丢弃并从官方方法重装。
- 本次不改 provider 重试策略（`mode: always` 对确定性 400 的 99 次重试是放大器，不是根因）。

**验证**：

- 反证：修复前用同一 Cordis 代理 mock 跑 `onPreStep`，3000 次后调用 `compactIfNeeded` 复现 `RangeError: Maximum call stack size exceeded`，`diag.guardedEngines` 涨到 3001；修复后 3000 / 5000 / 8000 / 12000 次均正常，`guardedEngines` 恒为 1。
- `node --test test/compact-quality.test.mjs`：26/26 通过（含新增 2 条）。

## 1.45.10 — 2026-12-16

### 自述文件只描述当前版本

`README.md` 的校验门禁说明去掉「DSH 0.3.0-rc.2 起……」的版本前缀（历史沿革只记在 CHANGELOG；`validateSessionLog` 的来由见 1.45.9 条目）。

## 1.45.9 — 2026-12-16

### 日志修复工具适配 DSH 0.3.0-rc.2；新增缺失附件引用修复

**背景**：2026-12-15 两个定时任务会话因历史里的图片附件对象已不在本机附件库中，每次模型请求都在本地准备阶段失败并报 `ATTACHMENT_NOT_FOUND: Attachment object is missing.`；provider 配着 `retryPolicy.mode: always`，把它当可重试错误无限重试（分别 1564 / 1381 次，持续 4 小时多，直到用户中止；Timeline 总结另失败 254 / 224 次）。同时发现 `scripts/repair-session-log.mjs` 的门禁 4 仍调用 `Session.fromRestore`，而 DSH 0.3.0-rc.2 已移除 `Session` 类在 `@deepseek-ai/dsh-session` 的导出与 `fromRestore`；完整校验入口改为 `@deepseek-ai/dsh-session-store` 的 `validateSessionLog(header, events)`，脚本跑门禁 4 时会直接失败。

**改动**：

- 新增 `scripts/lib/session-validator.mjs`：共用校验器，从 `app.asar` 同时抽出 `@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-session-store` 及其 import 依赖闭包，调用 `validateSessionLog` 做 header / 事件信封 / seq 连续 / 继承边界 + surface 重放的完整校验；缺 `app.asar` 时给出明确报错。
- `scripts/repair-session-log.mjs`：门禁 4 改用上述校验器，文档与日志文案同步（不再写 `Session.fromRestore`）。
- 新增 `scripts/repair-missing-attachments.mjs`：扫描模型可见 `user/message` 中指向不存在对象（`<DSH_HOME>/attachments/v1/objects/<sha 前 2 位>/<sha>`）的 image 块，替换为文字占位（保留原文件名、完整 sha256、尺寸、字节数与原话）；只重压缩被修改的帧，其余帧逐字节保留；默认 dry-run，`--apply` 先备份、写入前做 size/mtime 并发保护、写入后用官方 `validateSessionLog` 复验；支持 `--dsh-home`、`--asar`；文档说明改盘后需完全退出并重开 DSH 才生效。
- `README.md` 增加缺失附件修复用法与生效说明；新增 `test/repair-missing-attachments.test.mjs`（4 项）。

**验证**：

- `node --test test/repair-missing-attachments.test.mjs` 4/4 通过；
- 在两个真实会话日志的临时副本上跑 `repair-missing-attachments.mjs`：dry-run 通过；`--apply` 写回并复验通过（两份分别改写 2 条 / 1 条 `user/message` 事件，帧数保持 4163 / 4526，字节数 5007055→5007160、3324481→3324546）；重跑为 no-op；
- 对注入了 `turn/end.reason=null` 的副本跑 `repair-session-log.mjs` dry-run：五道门禁全部通过，门禁 4 输出 `DSH validateSessionLog: 通过（6366 条事件）`。

## 1.45.8 — 2026-12-13

### 适配 DSH 0.3.0-rc.1：四类 RPC 通道的前置认证 + 公开分享页放行

**兼容破坏（用户可见）**：在 0.3.0-rc.1 上，这个插件的**四个浏览器半功能全部失效**——
分享按钮点「创建分享链接」报错、中断重试按钮变隐藏占位、谷峰开关显示「高峰 —」且不可用、
侧边提问探针失败、官方「上下文已用」面板里的压缩动作也被判成「当前部署未启用压缩插件」。

**根因（运行时源码 + 真机探针）**：0.3.0-rc.1 把 Web 路由的鉴权改成**前置认证**——
`WebRoute` 新增 `auth?: WebAuthenticationRule`，缺省即 `'required'`，由 `webServer` 在
**调用 handler 之前**跑 `authorize()`，未准入的请求直接 401 / 403 / 503，并把准入的
`PeerScope` 作为 handler 第三个参数传入。本插件四条 RPC 仍按旧模型在 handler 内部调
`connection.admit(req)`，而 rc.1 的 `Connection#admit` 需要读调用方上下文的
`connection.authentication`；插件没 inject 这个子服务，Cordis 直接抛
`cannot get property "connection.authentication" without inject`，被插件自己的
`catch` 吞成 `HTTP 500 admission failed`，浏览器半于是把每条通道都判成「不可用」。
同一轮还发现**公开分享页**在 rc.1 会被缺省的 `required` 拒成 503——分享链接本来就不带凭据。

**改动**：

- 四条 RPC 通道（`lib/rpc.mjs`、`lib/retry/rpc.mjs`、`lib/offpeak/rpc.mjs`、
  `lib/sideask/rpc.mjs`、`lib/context/host.mjs`）**删掉 handler 内的
  `connection.admit(req)`**，改由 webServer 的前置认证负责（缺省 `required` 正是需要的语义），
  拒绝分支整段移除；`POST` 方法检查等 handler 自身边界保持不变。
- 公开分享页（`lib/public.mjs`）显式 `auth: 'anonymous'`：准入边界是 URL 里 24 字节随机
  token，不是 Peer 凭据；不写就是缺省 `required` → 503，分享链接对外失效。
- 注释同步改写（旧注释还在解释「rc.5 没有路由级 auth」这类已过期事实）。

**验证**：`node --test "test/**/*.test.mjs"` 557 项全绿（`test/routes.test.mjs` 按新语义
重写：公开页 `anonymous`、三条 RPC 不写 `auth`、handler 不得调 `admit`；`test/context.test.mjs`
与 `test/offpeak-rpc.test.mjs` 把 mock 的 `admit` 改成「一调就抛」，放行路径必须仍然 200）。
真实 Loader（0.3.0-rc.1）web 沙箱：五个 `session_*` 工具在 headless 沙箱里真实执行并回读；
web 沙箱里 `context` 通道 `diag` 返回 `llmTimeouts.mode = "adapter"`、`summarizerPatched = 1`、
`guardedEngines = 3`；点「压缩」跑出真实 `compaction/start` → `compaction/summary` →
`compaction/end`（无 error，journal `manual-done` 2.8 秒 / 4 项）；分享对话框创建出真实链接，
**不带任何凭据**请求返回 200 并渲染只读页；谷峰开关从占位「高峰 —」变成真实相位「空闲 32h25m」。

**用户动作**：升级插件后按 §5.1 让新代码生效——Host 半需**重启 DSH**；只用新界面时可 F12 重载
渲染进程。旧的 rc.5 及更早运行时不再兼容（已按上游语义前移鉴权，不回退双写）。

## 1.45.7 — 2026-12-10

### 单次摘要的「不可恢复失败」不再静默：写 journal + 进 diag

排障盲区（沙箱回放实录）：压缩只留下 `compaction/end.error = "Connection error."`，分不清这次
失败是死在**单次摘要**还是**分块阶段**、是模型调用还是本地逻辑——因为单次摘要的 catch 里
`if (!recoverable(error)) throw error` 直接抛，什么痕迹都不留。

**改动**：不可恢复的单次失败现在会写 `single-shot-failed`（sessionId / code / message /
timeout / overflow / **estimated 与 singleShotMaxTokens** / shape），并计入
`diag.singleShotFailures` 与 `diag.lastSingleShotFailure`；与 `chunkedFailures` 分开，
`connection error`、`no adapter`、4xx 这类错误一眼可归因。

**验证**：新增 1 条接线级单测（TRANSPORT 错误 → 重试 3 次后失败、不回退分块、journal 有
`single-shot-failed`、diag 计数与最近现场正确）；全量测试全绿。

## 1.45.6 — 2026-12-10

### 热载自愈再修一层：跨模块实例的 wrapper 链必须整体丢弃

1.45.5 只处理了「旧版本 wrapper 没有 `Symbol.for` 标记」的情况，但漏掉了更常见的一种：
1.45.4/1.45.5 **自己**装的 wrapper 是带标记的，HMR 热载后新模块看到标记就跳过了安装，
而那条带标记的 wrapper 下面**还埋着 1.45.3 及更早的整条旧链**（当时是在旧链上装的）。
结果：新代码以为「已装好」，实际每次压缩仍会经由旧链递归。现场验证：第二次热载后日志
只有 `attach`、没有任何安装记录，旧链继续存在。

**修法**：用**模块实例令牌**（`Symbol.for('…chunked-summarizer-instance')` 存一个模块级唯一
对象）区分「同一个模块实例装的」与「上一个模块实例装的」：
- 令牌相同 → 本实例已装，跳过（保持 1.45.4 的去重效果）；
- 令牌不同（HMR）→ 无论有没有标记，都视为旧链：`Reflect.deleteProperty(engine, 'summarize')`
  一次性丢弃整条链（链只存在于闭包里，删 own property 就全没了），让 `summarize` 回落到
  原型上的官方实现，再干净地装一层，并记 `summarizer-legacy-wrapper-removed`（含 `hadMarker`）。

**验证**：新增 1 条单测（旧模块实例带标记的 wrapper + 其下旧链 → 必须丢弃并从官方重装）；
全量 `node --test` 554 → 555 条全绿；live 宿主热载后日志出现
`summarizer-legacy-wrapper-removed` + `originalName: "summarize"` 的单次安装。

## 1.45.5 — 2026-12-10

### 热载自愈：删掉旧版本留下的无标记 wrapper，避免 HMR 之后递归链继续存在

1.45.4 修掉了「同一引擎被反复包 wrapper」的根因，但**已经装上去的旧 wrapper 还在**：
旧版本（≤1.45.3）的补丁函数没有 `Symbol.for` 标记，而 HMR 热载只换模块、不重建引擎
实例。于是热载后新代码会在旧链之上再装一层，递归仍会经由旧 wrapper 发生（实测热载后
日志出现 3 条 `originalName: "patchedSummarize"` 的安装记录）。

**修法**：安装前检查目标——若 `summarize` 是**实例 own property**、名字是
`patchedSummarize` 且没有本版本标记，说明是自己上一个模块实例留下的，`Reflect.deleteProperty`
删掉它让 `summarize` 回落到原型上的官方实现，再从干净状态安装；并记
`summarizer-legacy-wrapper-removed`。只删有该名字且无标记的 own property，不会误删别的插件补丁。

**验证**：新增 1 条单测（原型上放官方实现 + 实例上放旧 wrapper → 必须删掉并从官方重装）；
全量 `node --test` 554 条全绿；live 宿主 `devkit_fast_restart` 热载后，压缩日志从 3 条
`originalName: "patchedSummarize"` 变为「删除旧 wrapper 1 条 + `originalName: "summarize"` 1 条」。

## 1.45.4 — 2026-12-10

### 修复压缩无限嵌套：Cordis 代理让「按对象身份去重」永远失效，同一引擎被反复包 wrapper

**现象**（会话 `session-a08fa16a`，小组长 remote-env-lead，19 回合 / 304 步 / 486 次工具调用）：
自动压缩从 13:44 跑到 14:47（**63 分钟**）没有结束，用户中止时日志里**125 条
`chunked-failed` 在 60ms 内一起冒泡**（`elapsedMs` 22s→3762s、`segmentCalls` 1→132）；
紧接着手动 `/compact` 又跑了 23.5 分钟后 `SUMMARY_FAILED`。压缩日志显示同一会话
`chunked-start` → `segment 1/1` → 再 `chunked-start` 无限循环，`available` 恒为 907721、
`promptChars` 从 478415 缓慢降到 ~5000，没有一条 `chunked-done`。

**根因**（不是「官方摘要内部重入」——1.45.0 的判断错了）：
Cordis 的 service **每次属性访问都返回新的 Proxy**（`createTraceable` /
`createShadowMethod`），所以 `installChunkedSummarizer` 里按对象身份的 `WeakSet` 去重
**永远认不出同一条真实服务**。而 `agent/pre-step` 每一步都 `guardForAgent` →
`ensureSummarizer`，于是同一引擎被反复包 wrapper：`original` 变成上一次的
`patchedSummarize`，形成 `official ← patched_1 ← … ← patched_N` 的链（该会话 125 层）。
每个 wrapper 的 `synthesizing` 是**自己的闭包变量**，只护得住自己那层；而
`deps.synthesize()` 调到的 `original` 恰好是下一层 wrapper → 继续分块。会话级
`forcedChunked`（单次摘要失败后记住）又让「摘要的摘要」每层都走分块，于是 125 层 ×
每次一次段摘要调用 × 约 30 秒 = 63 分钟。

**修法**：

1. 用 `Symbol.for('dsh-session-enhance.chunked-summarizer')` 标记补丁函数，安装前检查
   `original[mark] === true` —— 跨代理、跨模块实例都能去重，杜绝 wrapper 叠加；
2. 增加 **driver 级、按会话 id 的跨 wrapper 深度护栏** `chunkedDepthBySession`：
   本会话已有分块在跑时，任何再进入的摘要调用直接退回单次摘要，并记
   `chunked-nested-refused` + 诊断计数 `chunkedNestedRefused`（正常恒为 0）；
3. 安装时写 `summarizer-patched` 日志（`originalName` 必须是 `summarize`；若再出现
   `patchedSummarize` 就是又叠了 wrapper）。

**验证**：

- 单测（`test/compact-quality.test.mjs`）：新增两条——① 用 Cordis 同款代理模拟
  「每次访问都是新对象」，120 次 `ensureSummarizer` 后只安装 1 次、只发生 1 次分块；
  ② 模拟历史遗留的第二层 wrapper，嵌套分块被深度护栏拒绝并留痕。**反证**：临时撤掉两处
  修复后，第一条测试实际安装 **121 次**（`summarize` + 120 次 `patchedSummarize`）、
  第二条拒绝次数为 0——与生产事故指纹一致。
- 沙箱真实 Loader（web profile，强制分块验证）：修复前同一引擎被装 **3 次**
  （`originalName: summarize → patchedSummarize → patchedSummarize`）、总摘要栈显示
  `retryTransient → synthesize → original.call` 直接进到 `patchedSummarize`、3 层嵌套分块；
  修复后 `summarizer-patched` **仅 1 次**、`chunked-start` **仅 1 次**（5.4 秒完成），
  无嵌套。
- 全量 `node --test`：552 → 553 条，全绿（新增 2 条、替换掉 1 条基于错误假设的护栏用例）。

## 1.45.3 — 2026-12-10

### 修复 1.45.1 的错误修法：按 seq 删撞号事件会留下 seq 缺口

1.45.1 删掉了脚本补写的非法 `compaction/end`，但**按 seq 删除**——撞号时同一个 seq 上
还有宿主写的合法事件（`command/done` / `agent/inbox/spliced`），被一起删掉了。结果官方
`restore.decodeRow` 报：

```
released v2 row 13386 has seq gap (expected 13386, got 13387)
```

日志**仍然损坏**。1.45.1 的复刻校验器只查"无重复 seq"，没查"seq 连续"，所以误判为通过。

**修法**：改为按**内容指纹**（error 文案 + type + compactionId）精确删除，只删脚本造的那一条，
保留宿主事件；校验增加 seq 连续性。从备份恢复后重修了两份会话。

**验证**：这次用**官方真实解码器**（Electron 加载 asar 内
`dsh-session-persistence-jsonl` 的 `decodeCurrentGeneration`）——两份会话均解码通过
（13393 / 1328 events）。全量 552 → 552 pass / 0 fail / 0 cancelled。

## 1.45.2 — 2026-12-10

### 修掉「宿主空闲时压缩重试静默挂死」

`retryTransient` 的退避等待 `sleepWithSignal` 用了 `timer.unref()` —— 这个定时器不持有
事件循环，宿主空闲时事件循环排空，Promise 永不 resolve，压缩卡在重试步骤。

测试里表现为 `Promise resolution is still pending but the event loop has already resolved`，
连带 11 条用例被 `cancelledByParent`。此前一直把它当成「基线问题」放过 —— 那是真缺陷。

**修复**：去掉这处 `unref`。`unref` 只该用在「进程退出时丢掉也无妨」的后台轮询，
不能用在「等它才能继续」的链路上。

**验证**：全量 552 条 → 552 pass / 0 fail / **0 cancelled**（此前长期 541 pass / 11 cancelled）。

## 1.45.1 — 2026-12-10

### 修掉修复脚本自己造成的两份会话日志损坏

两个会话报「历史加载失败：stored log is corrupt: complete frame contains a torn JSONL record」。
**是我上次在宿主运行时执行修复脚本造成的。**

- 报错文案的真实含义：官方 `consumeEventLine` 在 `decodeRow` 抛错时不推进 `committedBytes`，
  `committedBytes !== inputBytes` 才抛这个文案 —— 真实含义是「有一行事件**解码失败**」，
  本次帧结构、zstd、JSON 语法全部正常。
- 根因 1（0b18153b）：seq 撞号。脚本用 `last.seq + 1`，宿主并发写入同 seq。
- 根因 2（333917ef）：补写的 end 缺 `sourceCommandId`，v4 状态机拒绝。

新增 `scripts/repair-compaction-event.mjs`（备份 → 原子替换 → 官方等价复验 → 不通过回滚），
并给两个修复脚本加宿主存活硬拦截。全库 2747 份日志扫描仅这 2 份受影响，均已修复。

## 1.45.0 — 2026-12-10

### 压缩质量：减少无关内容保留与关键上下文丢失 + 修掉总摘要无限递归

**背景**：用户反馈「dsh 自带压缩问题多，插件虽已改进但效果仍不佳」，并要求结合真实 dsh 会话
排查压缩失败。全库取证（2737 份会话日志，608 次 `compaction/start`、455 次失败）后定位到
四个质量根因与一个此前**从未被覆盖**的失败类。

#### 一、总摘要无限递归（真实事故：session-333917ef 手动压缩跑满 1800 秒）

**现象**：修掉该会话的残留压缩锁后，手动压缩 4 段摘要 3 分钟就跑完了，本该只做**一次**
官方总摘要就结束——journal 却显示连续 4 次 `chunked-start`，每次只有 1 段、输入越来越小
（18147 → 5066 → 4854 chars），直到 1800 秒被掐断，会话再次被残留 `compaction/start` 锁死。

**根因**：分块摘要的最后一步 `deps.synthesize` 调的是捕获来的 `original`（官方原 summarizer），
但**官方 summarizer 内部会再次调用 `engine.summarize`** —— 而那个属性已被我们替换成
`patchedSummarize`。于是重新进入分块路径，把上一次的输出当成新的「被压缩范围」再压一遍，
无限递归。

**修法**：`installChunkedSummarizer` 加**递归护栏**（`synthesizing` 标志）：处于总摘要调用栈内时，
`patchedSummarize` 直接转发给 `original`，绝不再进分块。

#### 二、摘要输入未瘦身（无关内容保留 + 关键上下文丢失）

tool result 正文与 tool-call `arguments`（整份文件内容、整段脚本、构建日志）是压缩输入里
体积最大、信息密度最低的两类内容，原样送进摘要会挤占预算，把真正承载意图的对话文本挤出
摘要范围。

**新增 `lib/compact/shape.mjs`**：摘要前降采样这两类内容——
- tool result 保留头尾 + **信号行**（错误 / 失败 / 路径 / 待办），中间折叠并标注；
- `arguments` 逐字段处理：短字段（路径、命令、标识符）原样保留，长字符串值截断并标注原长；
- **不删消息、不删内容块**：tool-call ↔ tool-result 的协议配对与官方 `summarize({messages, tools})`
  的输入契约都不变；
- **人写的文本默认不裁剪**（`DEFAULT_TEXT_CHARS = 0`）——压缩的目的正是留下它们；
- 最近 6 条消息**永不瘦身**（当前回合的现场）。

实测（20 轮真实形态会话）：1,246,851 → 171,405 字符，**砍掉约 26.9 万 tokens**，
错误行、文件路径、最近现场全部保留。

#### 三、工作预算超限时整段丢最旧内容（关键上下文丢失）

旧实现从最新一行往前累积到预算用完，把最旧的内容整段丢掉——而**最旧的那几行正是任务定义
与最初的关键决策**。现在改为「**保头（任务定义，≤15% 预算）+ 保尾，丢中间**」，被丢弃的部分
用显式标记写进 checkpoint，不假装摘要覆盖了它。

#### 四、段摘要指令没有取舍（无关内容保留）

旧指令只有一句「preserve 一堆东西」，模型会把大段工具输出照抄进摘要，同时漏掉「未完成的工作」。
现在给出 **MUST PRESERVE**（意图与约束 / 决策与理由 / 未完成工作 / 定位信息）与
**MUST DROP**（工具输出正文 / 已解决的重试 / 被后续推翻的内容）两张清单。
段摘要与总摘要的截断改用 `clipSummaryText`，从中段捞回信号行。

#### 五、`terminated` 从未被识别为暂时性失败

全库取证发现 `terminated`（Node fetch/undici 连接被对端断开）不在任何识别表里，被归入
「确定性失败」→ 触发 15 分钟冷却。真实后果：会话 333917ef 的压缩日志里 **949 次**
`chunked-failed: terminated` 全部落在这个分支上——一个本该「退避几秒重试」的网络抖动被当成
「同样的输入重试必然同样失败」。现在归入暂时性失败（只匹配整条消息就是 `terminated` 的形态，
避免把用户主动中止误判成可重试）。

#### 六、两个会话被残留压缩锁永久锁死（已修）

`session-333917ef-7429-48dc-9906-4584e9001818`（seq 13385）与
`0b18153b-bac8-4a29-b9f0-45bef9719259`（seq 1325）的 `compaction/start` 没有配对 `end`，
重启也不清除。已用 `scripts/repair-compaction-lock.mjs --apply` 修复（脚本自带备份+复核）。
**注意：宿主在跑时不要执行该脚本**（两个写者会互相覆盖）。

#### 改动清单

1. **新增 `lib/compact/shape.mjs`**：摘要输入瘦身（`shapeSummaryInput` / `shapeToolResultText` /
   `shapeToolCallArguments` / `clipSummaryText` / `describeShape`）。
2. `lib/compact/summarizer.mjs`：`formatMessage` 走瘦身；预算裁剪改「保头保尾」；段摘要指令
   改为 MUST PRESERVE / MUST DROP；段摘要与总摘要截断改用 `clipSummaryText`。
3. `lib/compact/host.mjs`：**递归护栏**；单次与分块摘要都先瘦身；`diag` 暴露
   `shapeRuns` / `shapeCharsRemoved` / `shapeTokensRemoved` / `shapeToolResults` / `shapeToolCalls`。
4. `lib/compact/overflow.mjs`：`terminated` / `fetch failed` 归入暂时性失败。
5. `index.js`：4 个 volatile 配置——`summaryToolResultChars`（2000）、`summaryToolCallArgChars`（800）、
   `summaryTextChars`（0 = 不裁剪人写文本）、`summaryKeepRecentMessages`（6）。
6. **新增 `scripts/audit-compaction.mjs`**：全库会话取证（失败聚类 / 残留锁检测）。
   **坑**：DSH 的 `session.v4.jsonl.zstd` 是**逐帧追加**的，`zstdDecompressSync` 只解第一帧，
   必须按帧魔数 `28 B5 2F FD` 切开后逐帧解压。
7. **新增 `test/compact-quality.test.mjs`**（21 条）。

**验证**：`node --test` 548 条 → 537 pass / 0 fail / 11 cancelled。11 条 cancelled 是**改动前
就存在**的基线问题（`test/compact-summary-retry.test.mjs` 自身的事件循环缺陷：
`Promise resolution is still pending but the event loop has already resolved`），与本次改动无关。

写测试时抓到并修复了自己的两个真实缺陷：① 信号行判据用裸词 `line|seq|commit|sha` 会匹配
噪音行、吃光信号预算；② 阈值写 `0` 被 `Math.max(64, …)` 悄悄钳成「截到 64 字符」——
那会制造「配了不裁剪、实际把关键上下文砍没了」的最坏失败，现在统一按「不裁剪」处理。

## 1.44.1 — 2026-12-10

### 可观测性 + 一处竞态：超时是否生效、触发几次、最近一次是谁

**背景**：1.44.0 交付后复盘发现，这道能力是**在私有运行时收口上 patch** 的，但用户能
看到的只有启动日志里的一行 `timeoutMode`——而实测沙箱/headless 不落启动日志；于是
「闸到底装没装上、最近有没有真的超时、是首字节还是静默」事后无法回答。同时发现一个
竞态：**用户点停止 / 回合被取消时，如果恰好撞上闸门到期，会补一条 `TIMEOUT` 终局**，
把「用户中止」误记成「上游超时」。

**改动**：

1. `lib/llm/timeouts.mjs` 新增 `createTimeoutDiagnostics()`：按 `first-byte` / `idle`
   计数，并记录最近一次的时间、provider、model、purpose（不保存 prompt 与密钥）。
2. `context/diag` RPC 新增 `llmTimeouts` 字段：`{ mode, firstByteMs, idleMs,
   firstByteTimeouts, idleTimeouts, lastTimeoutAt, lastTimeoutKind, lastTimeoutProvider,
   lastTimeoutModel, lastTimeoutPurpose }`；读取器抛错时**省略该字段**、其余诊断照常。
3. `enforceStreamTimeouts()` 新增 `callerSignal`：调用方已 abort 时只清理、不产出终局、
   不计诊断（用户中止不能被记成上游超时）。
4. 降级显式化：`installLlmTimeouts` 返回 `mode`，`index.js` 在 `event`（只能快速失败、
   不能提前取消）与 `none`（完全没装上）时各发一次 **warn**，不再只有 info 日志。

**验证**：`node --test` 全绿（新增 3 条：诊断计数/归因、调用方 abort 竞态、`diag`
透出与读取失败降级）；其余 523 条无回归。

## 1.44.0 — 2026-12-10

### 新能力：模型请求的两道流式超时（设置页「超时配置」）

**背景**：用户在处理 `session-3d5ff59d` 时贴出界面上的「重试延迟 546 毫秒 / 失败原因：pi-ai
stream idle timeout after 300000ms」，并追问这个超时在哪里配置。排查结论：

1. 超时来自 `@deepseek-ai/dsh-llm-pi-ai` 的 `streamIdleTimeoutMs`（本机 profile 给 `sub2api`
   路由显式写了 `300000`，恰好等于默认值 5 分钟）；它是**按 provider 配置**的，插件改不了；
2. 该路由 `retryPolicy: mode always`，所以每次超时后官方 `llm-retry` 立刻重试，而重试仍会
   等满 5 分钟——该会话日志里共 6 次 `llm/retry`（turn 12/40/41），累计空等约 30 分钟；
3. pi-ai 只有「流中静默」一种形态：首 token 之前的长等待与流中卡住共用同一个 5 分钟。

**改动**：

1. `lib/llm/timeouts.mjs`：新增两道可配置的流式超时——
   - `streamFirstByteTimeoutMs`（默认 `60000`，范围 1–120 秒）：请求开始 → 第一个 chunk；
   - `streamIdleTimeoutMs`（默认 `120000`，范围 60–600 秒，`0` = 关闭）：chunk 之间的最大间隔。
   两者都在**适配器边界**（`llm.adapterStream`）注入独立 `AbortSignal` 并包一层 race：超时后
   abort 自己的 controller（适配器内部 `AbortSignal.any` 会真正取消 HTTP），再交回一条
   `TIMEOUT` 终局失败；**是否重试仍由官方 `llm-retry` 按 `retryPolicy` 决定**，插件不抢这层。
   `adapterStream` 不存在（未来版本改名）时降级为 `llm/stream` 事件监听（能快速失败、不能
   提前取消），启动日志以 `timeoutMode=adapter|event|none` 标明实际通道。
2. **为什么不放在 `llm/stream` 事件里换 signal**：Cordis waterfall 的 `next()` 不接受参数，
   监听器无法把 signal 交给适配器；而在事件层复制 options 会丢掉 `markAgentLoopRequest` 的
   进程内标记，`dsh-session-title` 依赖它判断主请求，标题生成会失效。放在 `adapterStream`
   （waterfall 之后、适配器之前）既保留事件语义，又能真正取消请求。
3. `Config` 增加两个 volatile 字段；`index.js` 在 compaction driver 之前安装（压缩摘要请求
   同样受约束），ready 日志带上 `timeoutMode`。
4. 设置页：自绘卡片在「自动压缩」下方新增「超时配置」区块，两个数值字段按**秒**显示、按
   **毫秒**写回（`streamFirstByteTimeoutMs` / `streamIdleTimeoutMs`），带官方
   `SettingsValueField` 的「已覆盖 / 恢复默认 / 非法值」行为；中英文案与范围提示齐全。
5. 根因侧建议（写在 README）：`sub2api` 路由的 `streamIdleTimeoutMs: 300000` 与
   `retryPolicy.mode: always` 是问题放大器——超时后可考虑把路由值调大，或把 `always` 改成
   `normal` 以避免无限重试。

**验证**：`node --test` 全绿（新增 `test/stream-timeouts.test.mjs` 18 条：默认值/区间归一、
首字节与静默超时、`0` 关闭、下游报错透传、`fuseSignal` 双向 abort、`adapterStream` 安装/
幂等/restore、事件降级、client 字段「毫秒存储 / 秒显示」换算、设置卡片渲染出「超时配置」区块、
以及「不引入非流式字段」的静态门禁）；真实 Loader 沙箱回归见提交信息。

## 1.43.2 — 2026-12-09

### 可诊断性：区分「会话级压缩锁」与普通 busy + 提供只读检测与修复脚本

**背景**：用户问「为什么一个会话在压缩，另一个会话就不能压缩」时，排查发现存在两种完全不同的
`busy`：① 另一个会话正在压缩（正常互斥，且 1.43.1 已修客户端误置灰）；② **本会话日志里有未收尾的
`compaction/start`**——上次压缩被宿主强杀/重启打断留下的**永久**会话级锁，重启也不清除，
而官方只回一句「this process has an active compaction」，无法区分。

**改动**：

1. `lib/compact/lock.mjs`：按官方规则实现只读判定（从尾部取最近的 `compaction/start|end`；
   未配对 start 且其后没有 `session/end-seed` → 锁定），附 `describeCompactionLock()` 人话诊断。
2. Host：新增 `driver.inspectCompactionLock(sessionId)`（读一次会话日志，失败静默返回 undefined）。
3. 手动压缩失败路径：当官方返回 busy 时复核该会话锁；确实锁住则返回
   **`STALE_COMPACTION_LOCK`**（带 `staleStartSeq` 与 `repairScript`），并写 journal
   `manual-failed code=STALE_COMPACTION_LOCK staleStartSeq=…`，不再笼统报「会话正忙」。
4. **`scripts/repair-compaction-lock.mjs`**：给未收尾的 `compaction/start` 补一条带 `error` 的
   `compaction/end`（不伪造摘要、不改表层）；**默认 dry-run**、写前备份、写后重读复核；
   已解锁的会话明确回「无需修复」。
5. **防回归静态门禁**：`test/compaction-lock.test.mjs` 断言 `client.js` 不再出现页面级
   `contextActionState` 单例、必须使用 `contextActionStates` Map 与按会话取状态的函数、
   RPC 必须用点击时捕获的 `sessionId`——防止 1.43.1 的「一个会话压缩、所有会话按钮置灰」回归。

**验证**：`node --test` 全绿（新增 6 条：锁判定三种形态、补写事件形状、dry-run/apply+备份+复核、
无需修复路径、客户端静态门禁）。

## 1.43.1 — 2026-12-09

### 修复：一个会话在压缩时，另一个会话的「压缩」按钮也显示「压缩中…」并置灰

**现象**：用户截图——会话 A（顺灵 Boardmate，`compact · 正在压缩…`）正在压缩时，切到会话 B
（鸡器官识别，上下文 97%）打开「上下文已用」面板，B 的按钮也显示 `压缩中…` 且不可点；
用户理解成「A 在压缩，B 就不能压缩了」。

**根因**：客户端把面板动作的瞬时状态做成了**页面级单例**：

- `context.js` 的 `const contextActionState = { busy: false, note: '' }` 被所有会话共用；
  点一次压缩 → `busy = true` → 页面里任何会话的面板都渲染「压缩中…」并禁用按钮；
- 提示语 `note` 同样是单例：A 的压缩结果会显示到 B 的面板上；
- 服务端其实**没有**这个限制：官方压缩锁是按会话的
  （`assertNoActiveCompaction(session)` 只检查该会话日志里未配对的 `compaction/start`；
  `ManualCompactionError("busy", "requires an idle agent…")` 也只针对该会话的 agent）。
  所以这是纯客户端把「会话级」状态错误地放大成「页面级」。

**修法**：`client.js` 的面板动作状态改为**按会话隔离**（`contextActionStates: Map<sessionId, {busy, note}>`）：

- `busy`/`note` 都按键取用：只影响正在压缩的那个会话；B 会话保持可点；
- `runContextCompact` 在点击时捕获 `sessionId`，RPC、诊断查询与结果提示都落在该会话上
  （压缩期间切会话，结果不会写到别的会话）；
- 提示的 6 秒自动清除改为每会话一个定时器；卸载时全部清理。

**验证**：`node --test` 全绿；沙箱 UI 实测（两个会话）：A 压缩期间 B 的面板按钮保持「压缩」
可点，A 的结果提示不会出现在 B 上。纯客户端改动 → 生效只需 **F12 重载渲染进程**，不需要重启应用。

## 1.43.0 — 2026-12-09

### 对齐 Claude Code 的压缩设计：摘要输出预留 + 单次优先（分块降为兜底）+ 失败按 stop_reason 分类

**背景（对 1.42.0 的复盘）**：1.42.0 修掉了「段摘要输出预算被 reasoning 吃光」，但仍是
「先分块」的形态——而分块是 DSH 特有适配（官方 `compaction-basic` 的摘要请求是重放被压范围，
大会话必超窗）。对照 Claude Code 的公开资料（官方 context-window / errors 文档、平台
「compaction on demand」文档、社区源码分析仓库 how-claude-code-works、issue #42055）：

- CC 的摘要**单次**执行，并且把 `min(模型最大输出, 20,000)`（p99.99 摘要输出 17,387 tokens）
  作为 `reservedTokensForSummary` 从窗口里扣掉再算自动压缩阈值，另留 13,000 buffer；
- CC 也踩过「压缩确定性失败 → 每回合重试」：官方错误文档写明 v2.1.269 之前「无法总结完整交换
  时压缩总是失败，处于该状态的会话每个回合都会再次撞到同一错误」；社区补丁 issue #42055 记录
  最高 3,272 次连续失败，随后源码加入 `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` 熔断；
- CC/官方 compaction API 用 `stop_reason` 分流失败：`max_tokens` → 用更大 max_tokens 重发；
  `model_context_window_exceeded` → 更短指令/更少消息；其余 → 不带摘要继续、以后再压。

本次把三处能对齐的设计搬进 DSH 侧（不修改随附包，仍只在运行期包 `summarize()`）：

1. **摘要输出预留**（`lib/compact/tiers.mjs`）：压力预算改为
   `窗口 − 主请求输出预留 − headroom − 摘要预留`；摘要预留默认 16,384、按窗口 5% 收敛
   （`summaryReserveFor`）。`compactionBudget` 另给官方摘要输出预算设**下限**，部署把
   `compaction-basic.maxTokens` 配成 0/很小时也不会「以为装得下、实际摘要请求自己超窗」。
   `resolveTier` 把生效的 `summaryReserveTokens` 带进决策与 `diag`。
2. **单次摘要优先**（`lib/compact/summarizer.mjs` + `lib/compact/host.mjs`）：单次输入上限
   从固定 250K 改为 `min(可用预算, max(250K, 窗口 × 0.8))`（1M 窗口 ≈ 800K）——官方
   `compaction-basic` 触发时保留 16% 尾部，被压范围最大约 `0.8×窗口 − 0.16×窗口 = 0.64×窗口`，
   再乘保守估算 1.25 约 0.8×窗口，所以真实大会话会走单次（复用前缀缓存、少一个分块单点失败面）。
   **超时也按可回退**：单次请求放大后更可能慢到超时，新增 `isTimeoutFailure`，单次超时退到
   更小的分块请求，而不是整次判死（段摘要仍按瞬态重试，不会把「上游慢」误当「段太大」）。
3. **失败分类补齐**（`lib/compact/host.mjs` 的 `lastCompactionError`）：新增 `OUTPUT_CAP`
   （输出上限截断）分类与建议（调大 maxTokens / 降低 `summaryReasoningEffort`），
   与 `UPSTREAM_TRANSIENT` / `OVERFLOW` / `ABORTED` / `SUMMARY_UNUSABLE` 并存。

**测试**：新增 `test/compact-single-shot.test.mjs`（摘要预留收敛/预算公式/阈值不受影响、
单次上限按窗口与可用预算夹取、800K 估算走单次、`isTimeoutFailure`、单次超时→分块且记住会话、
`OUTPUT_CAP` 与既有分类）；
`test/compact.test.mjs` 更新小窗口阈值用例（128K：54,464 → 48,064）与 `describe` 形状。

**验证**：`node --test "test/**/*.test.mjs"` → **500 tests / 500 pass / 0 fail**；
真实 Loader 沙箱回归与独立审查见提交记录。

## 1.42.0 — 2026-12-09

### 修复：分块摘要 `segment summary hit the token cap with no text`（压缩反复失败）+ 确定性失败冷却

**现场（四份真实会话，同一根因）**：

| 会话 | 窗口 | 模型配置 | compaction 事件 | 单次耗时 |
|---|---|---|---|---|
| `session-9c876ab3`（E:\鸡器官识别） | 1M，压力 80.7–81.3% | sub2api / deepseek-flash / `reasoningEffort:"max"` | 5 次 start：2 次 cap-no-text + 3 次 aborted | 197 / 350 / 469 / 1800 / 26s |
| `session-333917ef`（E:\顺灵 Boardmate） | 1M，压力升到 90.6% | 同上 | 13 次 start：**12 次** cap-no-text | 108–1968s（中位 255s） |
| `b2c9b40e`（333917ef 的子代理会话） | 同上 | 同上 | **7 次** cap-no-text | — |
| `session-af588779`（ungrouped） | 同上 | 同上 | 1 次 cap-no-text（手动压缩） | 263s |

全库快照：`segment summary hit the token cap with no text` 共 **22 次 / 4 个会话 / 3 个工作区**
（12-08 15:57Z → 12-09 12:11Z，取证时仍在增长）；**2026-12-09 全天压缩 0 成功**。
四份会话累计失败等待 **约 150 分钟**。

根因链：1.41.7 给压缩摘要补了**会话当前**的 `reasoningEffort`（现场是 `max`），而分块路径的
段摘要输出上限固定 **8192**——推理 token 与正文共用同一份预算，reasoning 吃满后正文为空，
finish 是 `max-tokens`，插件抛 `segment summary hit the token cap with no text`，整次压缩判死。
1.41.7 之前（不传 effort）这一层表现为上游 400；补上 effort 后变成「每次 2–6 分钟、必然空正文」。
另外，熔断在 `agent/status → idle` 时被重置，确定性失败因此**每回合重试一次**：会话压力不降
（333917ef 触发规模 800,665 → 905,908 tokens 单调上升），循环持续恶化。

**改动**：

1. **摘要 effort 可配置、默认 `low`**（`lib/compact/summary-effort.mjs` + `Config.summaryReasoningEffort`）：
   `low` / `medium` / `high` / `xhigh` / `max` / `inherit`（`minimal`、`off` 归一化为 `low`；
   `inherit` = 跟随会话，即 1.41.7 的旧行为）。官方单次摘要（Host `llm.stream` 包装）与分块段摘要
   走同一配置。
2. **段摘要输出上限自适应重试**：第一次 8K；若 `max-tokens` 且正文为空，自动降 effort 到 `low`
   并把上限放大到 16K（最多 32K）重试一次，而不是让整次压缩失败。
3. **单次摘要的 `MAX_TOKENS`（官方 `summarization truncated at the token cap (incomplete checkpoint)`）
   归入「可回退」**：转分块摘要，而不是整次判死。
4. **分块路径把 JS 栈溢出当可回退**：段摘要二分/截断、总摘要去掉 system 头再重试，
   避免「一段炸掉 → 前面所有段白做」。
5. **确定性失败冷却**：失败分类为 `transient` / `aborted` / `deterministic`；确定性失败第一次即设
   15 分钟冷却（`REASON.COOLDOWN`），冷却期 pre-step 不再推迟、不再调用引擎，`agent/status → idle`
   也不重置（暂时性失败仍按回合重置）。手动压缩不受冷却限制。
6. **可观测性**：`l2-*` 与分块/段日志全部带 `sessionId`；新增 `single-shot-recoverable` /
   `chunked-start|done|failed` / `segment-start|done|failed`（含 `attempt` / `effort` / `maxTokens` /
   `elapsedMs` / `promptChars` / `textChars`）；`l2-failed` 带 `failureKind` / `cooldownMs`；
   闸门的早退原因（`COOLDOWN` / `DEFERRED_TO_TURN_STOPPING` / `COMPACT_LIMIT_PER_TURN` / `BREAKER_OPEN`）
   会写回 `lastDecision`（否则面板只能看到闸门之前的原始决策）；`get` RPC 透出
   `cooldownUntil` / `cooldownRemainingMs` / `lastFailureKind`。
   `diag` 新增 `l2Attempts` / `l2Successes` / `l2Failures` / `chunkedRuns` / `chunkedSegmentCalls` /
   `chunkedFailures` / `singleShotRecoveries` / `lastFailure`（含会话、code、是否输出上限/栈溢出）/
   `lastSuccessAt` / `deterministicCooldownMs`；`statusFor` 新增 `cooldownUntil` /
   `cooldownRemainingMs` / `lastFailureKind`；`summaryReasoningEffort` 在 diag/journal 里显示
   **归一化后的真实生效值**（`minimal`/`off` 显示 `low`）。
7. **测试**：新增 `test/compact-summary-cap.test.mjs`（预算上限、栈溢出恢复、总摘要降级、
   单次 MAX_TOKENS → 分块、段输出上限重试、journal/diag 字段、冷却与空闲重置语义、
   手动重置清冷却、`COOLDOWN` 写回 `lastDecision`）；
   `test/compact-reasoning-effort.test.mjs`、`test/overflow.test.mjs`、`test/context.test.mjs`
   同步扩展（effort 归一化/解析/尝试计划、`isMaxTokensFailure` / `isRecoverableSummaryFailure`、
   `get` RPC 新字段）。

**验证**：

- `node --test "test/**/*.test.mjs"` → **489 tests / 489 pass / 0 fail**；
- 真实 Loader（devkit headless 沙箱）：插件 5 行全部加载、`session_overview` 真实执行且输出通过运行时校验，
  无 `did not activate` / `tool returned invalid output`；沙箱已清理；
- `scripts/e2e/selftest.mjs`（压缩协议 fixture）→ **42/42 passed**；
- 门禁：locale / tool-names 通过；release 仅 `v1.42.0` tag 缺失（提交后补 tag）；
- 真实现场复算：默认 `low` 下段摘要不再把输出预算耗在 reasoning 上；即便某次仍空正文，
  自动重试一次而不是整次失败；确定性失败不再每回合重试。

**已知边界（如实登记）**：journal 里另有 97 条 `l2-failed` = `Maximum call stack size exceeded`
（2026-12-08 08:16–19:16），**没有**对应的 `compaction/start` / `compaction/end`，且 `l2-*`
当时不带 sessionId —— 无法归因到具体会话与阶段，属引擎事务之外的另一条失败路径。
本期只补了归因能力（`l2-*` 带 sessionId、`l2-failed` 带 `stackOverflow` / `failureKind` 标记）
与摘要链路的栈溢出恢复，**不在本期声称已定位/修复该 97 次**；下次复现可直接定位。

**生效方式**：Host 半改动（`index.js` / `lib/**`），**重启 DSH 应用**后生效（重启会 dispose
正在跑的子代理，先确认没有在跑的回合）。`summaryReasoningEffort` 是 volatile 配置，
设置页保存 / profile patch 修改后下一次压缩即生效。

## 1.41.7 — 2026-12-08

### 修复：压缩摘要请求缺 `reasoningEffort` → 上游 400 与无退避重试风暴

全库取证：412 条 `compaction/end.error` 里 **322 条（78%）** 是同一条
`400 Invalid option: expected one of "off"|"low"|"medium"|"high"|"xhigh"|"max"`，
只分布在 4 个会话、其中两个是 160/153 次的重试风暴。对照同一会话的正常回合：
`request/header.config` 明确带 `reasoningEffort:"max"` 且成功；而压缩摘要的两个入口
（官方 `summarizeWithLlm` 与本插件的分块摘要）都**没有传 `reasoningEffort`**，
上游因此拒绝请求（错误允许集合里也没有 DSH 的 `minimal`）。

修法（`lib/compact/summary-effort.mjs`）：

- 给所有 `purpose === 'compaction'` 的 `llm.stream()` 补显式 effort：优先用会话当前模型选择
  的值（正常请求正在用、上游接受）；`off` / `minimal` / 缺失 / 读不到时回退 `low`
  （不能回退 `off`：适配层会把 `off` 翻译成“省略”，重新踩同一个坑）；
- 单次摘要走官方 `summarizeWithLlm`，无法传参 → 在 Host `llm` 服务上包一层 `stream`
  （只动 compaction 用途、显式值不覆盖、幂等、卸载可恢复）；分块摘要（本插件入口）
  另外直接传参，两条路径都覆盖；
- 新增 `test/compact-reasoning-effort.test.mjs`（取值策略 / 不覆盖显式值 / 普通请求不动 /
  找不到 agent 回退 / 卸载恢复 / 无 llm 服务 no-op）。

### 验证

- `node --test "test/**/*.test.mjs"`：全绿（33+ 个测试文件，详见本次提交）；
- 预期效果（按取证口径）：压缩错误率 75.6% → 16.5% 量级（剩下的才是真实的连接/超时/503）。

## 1.41.6 — 2026-12-07

### 修：测试会污染真实压缩日志（阻断级审查项）+ 三处语义修正

独立审查（针对 1.41.5 / `c7a419f`）发现并修复：

1. **阻断级：测试把假的 `attach` 写进了用户真实 `~/.dsh` 压缩日志**。
   `test/entries.test.mjs` 的三处 `apply(mockCtx)` 会走到 `defaultCompactJournalPath()`，
   而 `node --test` 没有 `DSH_HOME` 时回落到 `homedir()/.dsh` → 真实 journal 里混入 3 条
   `{"kind":"attach","autoCompact":false}` 伪记录（实测 15:47:07.787–.789）。
   这会让下次排障误判「日志里这些 attach 是真实进程写的」。
   **修法**：`defaultCompactJournalPath()` 在 `process.env.NODE_TEST_CONTEXT !== undefined`
   （Node test runner 一定会设）时返回 `null`；测试改为显式验证这个守卫，并断言
   「清掉该变量后才按 DSH_HOME 定位」。真实 journal 里那 3 条伪记录已清理（有 `.bak-*` 备份）。
2. **`diag.journalPath` 语义**：写盘失败后 path 仍有值、但日志已不记，容易误读。
   新增 `journalEnabled`（写失败后置 false），并把 `noteManual` 的保留字段（`t`/`kind`）
   从 `...extra` 里剔除，避免被调用方覆盖。
3. **`timeoutMs()` 类型校验**：原来用 `Number(value)` 判有限，`null/''/false` 都会变成 0 被钳成
   下限 60s；现在只接受 `typeof value === 'number'` 且有限，其余一律回落默认 1800s。
4. **手动压缩计时起点前移到修剪之前**：`elapsedMs` 现在覆盖「修剪 + 压缩」全程，
   并新增 `pruneMs` 单独记录修剪耗时（原来计时从修剪之后开始，低估用户实际等待）。
   超时被 abort 时 `manual-failed` 带 `reason:'timeout'`，便于统计侧与 `manual-timeout` 去重。
5. **`diag.overflowEmpty`**：引擎返回 null（压缩空转、未写任何事件）单独计数，
   不再只能翻 journal。

**验证**：`node --test "test/**/*.test.mjs"` → **460 tests / 460 pass / 0 fail**；
新增 3 条测试（handler→driver 的 `noteManual` 四条路径接线、真实 driver 暴露 `noteManual`
且不再有 `noteManualTimeout`、`readTimeoutMs` 返回 `null/''/false/NaN/'x'` 时回落默认值），
并实测跑完整套测试后真实 journal 行数不变（35 → 35，mtime 未变）。

## 1.41.5 — 2026-12-07

### 修：按独立审查修正 1.41.4 的文案与死代码

1.41.4 的独立审查（另一位审查者通读 diff）指出三处问题，本版处理：

1. **文案过强**：README/CHANGELOG 原写「被丢弃内容在 checkpoint 里标注 `[N older line(s) omitted ...]`」，
   实际该标记只是插进**发给摘要模型的 transcript 首行**，最终 checkpoint 由模型生成、不保证逐字回显。
   已改成「喂给摘要模型，摘要可能不逐字保留」。
2. **死代码**：`driver.noteManualTimeout` 没有任何生产调用者（超时路径走的是 `noteManual('timeout')`），
   已删除；文档同步改为「超时写 `manual-timeout`（由 `noteManual` 统一写出）」。
3. **`available=0` 未覆盖**：新增测试覆盖 `undefined / 0 / 负数 / NaN / 非数字` 五种取值，
   确认都会退回旧上限而不是退化成零段摘要。

**边界（如实说明）**：journal 轮转在 Windows 多进程共享同一 DSH_HOME 时 `rename` 可能失败；
失败被吞掉并继续追加（不轮转、不影响压缩），此时单文件可能超过 512KB 上限——已在 CHANGELOG 注明。

验证：`node --test "test/**/*.test.mjs"` → **457 tests / 457 pass / 0 fail**。

## 1.41.4 — 2026-12-07

### 修「手动压缩永远做不完」：300 秒上限 + 工作量无界 + 失败无痕迹

**现场**（session-a112bb06，2026-12-07，3042 事件 / 正文约 **3.3M tokens**，1M 窗口的 3 倍）：

| 时间 | 事件 | 结果 |
|---|---|---|
| 06:32:48 | 面板「压缩」 | **正好 300.0 秒**后 `compaction/end.error = "This operation was aborted"`，命令文案 `manual compaction timed out` |
| 06:38:38 | 再点 | 又是 **300.0 秒**（这次末尾还撞上 503） |
| 06:47:57 | 再点 | 又是 **300.0 秒** |
| 06:55:18 | 再点 | 06:00:18 结束 —— 还是 **300.0 秒** |
| 期间 | 17 次 `CONTEXT_WINDOW_EXCEEDED` 重试 | **零个** `turn != null` 的 `compaction/start`（L3 没有任何动作） |

**根因（三个）**：

1. **手动压缩墙钟上限 300 秒太短**：3.3M tokens 的分块摘要需要十几分钟（~9-15 次模型调用），
   而每次都在同一秒被 abort，重来一遍仍撞同一堵墙 → 永远做不完，会话永远卡在 400 超窗。
2. **分块工作量按 `maxSegments × segmentTokens` 封顶**（1M 窗口下 ≈ 3.85M tokens），
   3.3M 的会话会切十几段；压缩只需要「摘要 + 最近尾部」，没必要读完 3 倍窗口的原文。
3. **失败无痕迹**：宿主日志不落盘、插件只写内存诊断，5 次失败 + 17 次重试事后无法判断卡在哪一步。

**改动**：

1. **超时默认 300s → 1800s（30 分钟）且可配置**：新增 `manualCompactTimeoutMs`（volatile，
   钳制 60s–2h），面板路径读取它；abort 文案带上实际秒数（`manual compaction timed out after 1800s`），
   超时同时写压缩日志（`noteManualTimeout`）。
2. **分块工作量收敛到一个窗口**：`workTokens = min(segmentTokens × maxSegments, budget.available)`，
   只摘要「最新一个窗口」，更旧的整段丢弃，并把 `[N older line(s) omitted ...]` 作为 transcript 首行
   **喂给摘要模型**（最终 checkpoint 由模型生成，不保证逐字回显该标记）；
   `available` 缺失/非法/≤0 时退回旧上限，行为不变。
3. **新增压缩诊断日志** `<DSH_HOME>/dsh-session-enhance/compact-journal.jsonl`（512KB 轮转，
   写盘失败自动禁用、绝不影响压缩）：记录 `attach`、`l2-start/l2-done/l2-failed/l2-no-engine`、
   `overflow-seen/attempt/done/failed`（含 reason: no-engine / reentry / compaction-error）、
   `manual-start/done/failed/no-range/timeout`。`diag` 里暴露 `journalPath`。
   - `overflow-done` 带 `result: null | { shadowedNodes }`，区分「引擎空转（返回 null）」与「真的压了」；
   - `engineFor` 解析失败时，journal 里带**三条路径各自的结果**（`describeEngineCandidates`：
     `agentPresets.serviceFor` / `agent.ctx.get` / `host ctx.get`），用来定位「指挥者 preset 隔离组
     下引擎解析不到」这类问题——本轮真实 Loader 复现显示现场最可能就是这条路径（未最终确证）。
   - 面板手动压缩的 start / end / 耗时 / 超时全部入 journal：以前这条路径在宿主日志里完全不可见。
   - journal 轮转在 Windows 多进程共享同一 DSH_HOME 时 `rename` 可能失败：失败会被吞掉并继续追加
     （不轮转、不影响压缩），此时单文件可能超过 512KB 上限。

**验证**：`node --test "test/**/*.test.mjs"` → **457 tests / 457 pass / 0 fail**；
新增 `test/compact-timeout-journal.test.mjs`（9 条）：默认 30 分钟、timeoutMs 读配置并钳制、
工作量按 available 封顶且保留省略标记、available 缺失时退回旧上限、journal 生命周期/禁用/轮转、
默认路径落在 DSH_HOME 下、`describeEngineCandidates` 三路诊断。
真实 Loader 回归（devkit headless 沙箱 + `llm/stream` 探针强制超限）：journal 依次出现
`attach → overflow-seen → overflow-attempt → overflow-failed(compaction-error)`，
会话日志出现 `llm/retry(turn=1) → compaction/start(turn=1)`，证明 L3 真的进了宏任务并解析到引擎；
手动超时 A/B（配置 60s）实测 **60.003s** 触发 abort 并写入 `manual-timeout`，300s 硬编码上限已不存在。

### 边界（如实说明）

- 30 分钟是**墙钟上限**，不是保证：上游 503 长时间不可用时仍可能失败（已有重试，失败原因现在会写进 journal）；
- 工作量封顶会**丢弃最旧的部分历史**（checkpoint 里明确标注），这是既有设计（1.31.0 起）；
- 自动压缩（L1/L2）触发条件不变。

## 1.41.3 — 2026-12-04

### 修：卸载/热载时取消尚未执行的溢出压缩定时器

1.41.1 把溢出压缩推迟到宏任务后，若插件在定时器触发前被停用/热载，回调仍会去调用已释放的服务。
现在把待执行的定时器记进 `pendingOverflowTimers`，`attach()` 返回的卸载函数统一 `clearTimeout`
并清空集合；定时器执行时会先把自己从集合里移除。

验证：`node --test "test/**/*.test.mjs"` → **448 tests / 448 pass / 0 fail**。

## 1.41.2 — 2026-12-04

### 诊断：溢出恢复的重入错误单独计数

1.41.1 把 `append cannot reenter` 归到 `overflowFailed` 里，和「上游 503 / 摘要失败」混在一起。
真实 Loader A/B 验证后补一个独立计数：`diag.overflowReentry`。

这样下次用户报「压缩没反应」时可以直接区分两种完全不同的故障：

| 现象 | 含义 | 下一步 |
|---|---|---|
| `overflowReentry > 0` | 插件又在 append 发布窗口里写会话（编程缺陷） | 查监听器是否被改回 inline 调用 |
| `overflowReentry = 0` 且 `overflowFailed > 0` | 压缩真的执行了，但上游/摘要失败 | 看 `overflowLastError` 与 `compaction/end.error` |

验证：`node --test "test/**/*.test.mjs"` → **448 tests / 448 pass / 0 fail**。
真实 Loader A/B 结论（devkit headless 沙箱 + `llm/stream` 探针注入 `CONTEXT_WINDOW_EXCEEDED`）：
旧版 `llm/retry` 之后插件这一路 **0 次** `compaction/start`（死在重入保护）；1.41.1 之后
**1 次** `compaction/start`，且无任何重入错误。

## 1.41.1 — 2026-12-04

### 修：溢出恢复（L3）从「静默失效」到真正触发 —— `session/event` 监听器不能在发布窗口内写会话

**根因（真实 Loader 复现，不是推测）**：`session/event` 是「post-commit append feed」，
监听器在 `Session.append` 的**发布窗口内同步执行**。旧实现直接在监听器里调用
`compactIfNeeded('context-overflow')`，而它第一件事就是 `pruner.pruneSession()` /
`session.append('compaction/start')` → 被 Session 的重入保护拒绝：

```
Error: session append cannot reenter while another append is being published
```

旧实现把这条错误 catch 成一条**不可见的 warn**，于是现场表现为「51 次 `llm/retry`
重试、0 次 `compaction/start`」——L3 从来没跑通过，1.37.0 的单元测试（mock ctx）看不见它。

**改动**：

- `onSessionEvent` 的压缩体**整段推迟到宏任务**（`setTimeout(0)`，`unref`）：解析、
  `ensureSummarizer`、`callEngine` 全在宏任务里（因为 pruner 也会 append）。
  不用 microtask——它仍可能在同一个同步发布栈内执行；
- 新增 `isSessionReentryError`：命中 `append cannot reenter` 时单独计数并打**可见 warn**
  （`overflowLastError = "session append reentry: ..."`），这类「监听器写会话时机错」的
  缺陷不再静默；
- **顺手修正 1.41.0 的一个不可靠写法**：`ctx.inject(['compaction'], …)` 原来写在 `attach()` 里，
  而 `attach()` 跑在 `ctx.effect(factory)` 内 —— 在 effect 内部再 `ctx.inject` 不是可靠用法。
  现在新增导出 `installEagerSummarizer(ctx, driver, logger)`，在 **apply 层**调用
  （与 `installContextChannel` 同一层）；driver 暴露 `patchEngine(engine)`，
  `attach()` 只保留 `agent/created` 的补装。

验证：`node --test "test/**/*.test.mjs"` → **448 tests / 448 pass / 0 fail**；
新增/更新 `test/compact-summary-retry.test.mjs`：监听器同步栈内不压缩（必须等宏任务）、
重入错误被识别并计数、`installEagerSummarizer` 等服务就绪后才装、`agent/created` 补装。
真实 Loader A/B（devkit headless 沙箱 + `llm/stream` 探针注入 `CONTEXT_WINDOW_EXCEEDED`）：
旧版 0 次 `compaction/start`，新版出现插件这一路的 `compaction/start`，不再有 reentry 失败。

## 1.41.0 — 2026-12-04

### 修「手动压缩失败后会话卡死」：摘要调用重试 + 不再推迟 + 引擎解析兜底

**现场**（session-3ddd97d9，用户报「手动压缩失败」，界面文案是
`Compaction could not produce a useful summary. The attempt is recorded in the session log.`）：

| 时间 | 事件 | 数据 |
|---|---|---|
| 18:33:00 | 用户**打字**执行 `/compact`（`command/run` 的 `source.kind = "user"`） | 不是面板按钮，插件的手动路径没参与 |
| 18:33:00 → 18:35:01 | `compaction/start` → `compaction/end` | **121 秒**后失败 |
| 18:35:01 | `compaction/end.error` | `503 {"error":{"message":"Service temporarily unavailable","type":"api_error"}}` |
| 18:35:01 | `command/done` | 官方把 `ManualCompactionError('summary')` 统一成那句泛化文案 |
| 18:35 → 19:13 | 之后三个回合（167 / 168 / 170） | 每个请求都 `400 ... maximum context length`（code `CONTEXT_WINDOW_EXCEEDED`），`llm/retry` 重试到 **51 次** |
| 同时 | 会话日志 | **零个** `compaction/start` —— 一次压缩尝试都没有，会话彻底卡死 |

**根因（三个，互相独立）**：

1. **摘要调用没有任何重试**。`llm-retry` 只挂在 agent loop 的 `agent/request-error`
   （见随附包 `dsh-llm-retry/src/index.ts`），而压缩摘要走的是引擎内独立的
   `ctx.llm.stream()`（`summarizeWithLlm`）；`compactNow` 里也没有 `compactionRetries`
   （那个只用于自动 pressure 路径）。于是一次 503 = 整次压缩判死。
2. **推迟闸门假设回合会正常收尾**。1.40.0 把深度压缩从 `agent/pre-step` 推迟到
   `agent/turn-stopping`；但回合被用户中止时 `onTurnStopping` 直接 `return`，
   下一个 pre-step 又继续推迟 → 永远不压。现场这三个回合都是被用户中止的。
3. **溢出恢复静默失效**。`onSessionEvent` 拿不到引擎时直接 `return`，没有日志也没有计数
   （51 次 `llm/retry` 没有一次压缩尝试、事后无法定位）；同时 `ensureSummarizer` 只在
   pre-step / 溢出 / 面板按钮路径安装，**打字 `/compact` 可能用不到分块兜底**。

**改动（四条）**：

1. **摘要调用重试**（`lib/compact/overflow.mjs` 新增 `retryTransient`）：
   - 单次摘要、分块段摘要、分块总摘要三条调用都包一层；
   - 只重试**明确暂时性**信号（429/5xx/连接错误）；超窗 / abort / 摘要无内容立即抛；
   - 快速失败最多 3 次（0.8s / 1.6s 退避），慢失败最多 2 次（不把 2 分钟放大成 6 分钟）；
   - 退避等待可被取消信号打断。
2. **推迟闸门**（`lib/compact/host.mjs`）：`providerOverflow`（收到 `CONTEXT_WINDOW_EXCEEDED`
   后置位）与 `deferredPending`（上次推迟未兑现）任一为真时，pre-step 不再推迟；
   压缩成功后清 `providerOverflow`，压力跌破压缩阈值时清 `deferredPending`。
3. **引擎解析兜底**（`engineFor`）：preset → agent ctx → Host 平面依次尝试；仍拿不到时
   按 agent 告警一次（原来完全静默）。溢出恢复改用带退避重试的 `callEngine`，并把
   `overflowSeen / overflowAttempted / overflowFailed / overflowLastError` 暴露进 `diag`。
4. **提前安装分块摘要兜底**：`attach()` 时即给 Host 平面引擎装上补丁，并注册 `agent/created`
   给每个 agent 可见的引擎补装 —— 新进程里直接打字 `/compact`（不经过 pre-step）也有兜底。

### 验证

- `node --test "test/**/*.test.mjs"` → **445 tests / 445 pass / 0 fail**；
- 新增 `test/compact-summary-retry.test.mjs`（13 条）：暂时性重试成功/耗尽/不重试非暂时性、
  慢失败只再给一次、已 abort 不调用、摘要补丁端到端 503→重试成功、85% 压力先推迟、
  上次推迟未兑现时第二次 pre-step 直接压、收到 `CONTEXT_WINDOW_EXCEEDED` 后不再推迟、
  压缩成功清标记、引擎缺失时诊断可见、`engineFor` 三条解析路径、attach 与 agent/created 安装补丁。

### 边界（如实说明）

- 本版**不改变压缩阈值**，也不改变摘要输入的大小；
- 慢失败（≥5 秒）仍只再给一次机会：如果上游持续 503，压缩仍会失败（但会留下可读原因）；
- `retryTransient` 只覆盖摘要调用；自动路径原有的 `callEngine` 重试规则未动。


## 1.40.0 — 2026-12-04

### 修「卡住」：压缩时机 / 次数 / 可见进度（A+B+C）

**现场**（session-3ddd97d9，用户问「为什么卡住」）：

| 检查项 | 数据 |
|---|---|
| 会话是否死锁 | **否**：未返回工具调用 0，最后事件就在当下 |
| turn 135 跨度 | **32 分钟 / 19 step** |
| 其中一次自动压缩 | **753 秒（12.5 分钟）**，发生在 step 9→10 之间，期间什么都没发生 |
| 其中 step 15 | 312 秒后 `pi-ai stream idle timeout after 300000ms`，重试才继续 |
| 前 5 个回合（130–134） | 30 / 171 / 80 / 86 / 99 秒 —— **完全健康** |

结论：不是整体退化，也不是死锁，而是**「压缩时机不对 + 单次太慢」**：
深度压缩挂在 `agent/pre-step` 上同步 `await`，压缩那 12.5 分钟里用户消息进不来。

同一会话的历史更好说明问题：

| 时间 | 压缩耗时 | 结果 |
|---|---|---|
| 22:43 | **824s** | ❌ Connection error |
| 22:49 | 329s | ❌ EMPTY_RESPONSE |
| 22:52 | 178s | ❌ Connection error |
| 23:38 | 54s | ✅ |
| 10:34 | 107s | ✅ |
| 14:38 | **753s** | ✅ |

而 turn 88 一个回合里**连压 3 次**（824+329+178 ≈ 22 分钟）——「压完不够再压」把回合吃满。

**改动（三条）**：

1. **A 推迟**：`agent/pre-step` 只在压力 ≥ `DEFER_COMPACT_RATIO`（**0.9**，保命线）时当场压；
   其余情况**推迟到 `agent/turn-stopping`**（回合间隙，不挡用户消息）。
   拿不到压力比例时按「接近溢出」处理（保守：宁可当场压，也不要让请求 400）。
2. **B 限次**：同一回合最多压 `MAX_COMPACT_PER_TURN`（**1**）次，第二次起跳过并给
   `lastDecision.reason = COMPACT_LIMIT_PER_TURN`（换回合额度重置，不会永久不压）。
3. **C 可见**：压缩进行中在 `statusFor` 里暴露
   `compactionInProgress: { startedAt, elapsedMs, phase }`，并在开始时打一条 info 日志
   （"compaction starting (phase=..., ratio=...)"）。压缩结束/失败都会清掉，不会永远显示"压缩中"。

**效果**：12.5 分钟的压缩从「阻塞回合」变成「回合之间完成」；单回合不再出现连压三次。

### 验证

- `node --test "test/**/*.test.mjs"` → 432 tests / 432 pass / 0 fail；
- 新增 `test/compact-timing.test.mjs`（8 条）：0.82 推迟、0.95 当场压、turn-stopping 正常压、
  同回合第二次跳过、换回合重置、比例缺失按保命处理、常量取值合理（0.9 必须 > 0.8）、
  两个新 reason 已导出。

### 边界（如实说明）

- **推迟不是免压**：压力越过 0.9 仍会当场压（否则请求会 400）；turn-stopping 也会补一次。
- **单次耗时本身没有变**：12.5 分钟的大压缩仍存在，只是不再挡在回合中间。
  真正缩短单次耗时需要限制摘要输入量，受官方 `compactIfNeeded` 内部策略限制，本版未动。
- C 的「可见」目前落在 `statusFor`（`get` RPC / 面板可读）与日志；会话正文里不会插入提示，
  避免污染历史。

### 生效方式

**完全退出 DSH 再重开**。


## 1.39.1 — 2026-12-03

### 修：撤掉「单次压缩尝试 120 秒上限」——它会把正常但慢的压缩误杀

**用户指正**：1.38.0 的 120 秒墙钟上限设得太短，要求撤掉。

**依据（用户给的界面证据 + 会话日志互证）**：session-6b630cba 在 **2026-12-03 09:27:34**
成功完成的那次压缩，界面显示「时长 **341,486 毫秒**」——也就是 **341 秒**。
大会话的正常压缩本来就可能要几分钟，120 秒会把这种**正常但慢**的压缩误杀成失败，
反而制造新的失败面。

**改动**：

- 删除 `COMPACTION_ATTEMPT_TIMEOUT_MS`（120s）与包裹它的 `AbortController`/定时器逻辑，
  `callEngine` 恢复为把外部 `signal` **原样转发**——用户中止 / 回合取消照旧立刻生效，
  不额外加时限；
- **保留**「慢失败不重试」（`SLOW_FAILURE_MS = 5s`）：它不缩短单次尝试，只防止失败后再叠加——
  一次尝试已经耗掉几分钟才失败时，重试只会把 6 分钟放大成 18 分钟（1.38.0 的现场观测）。

### 验证

- `node --test "test/**/*.test.mjs"` → 424 tests / 424 pass / 0 fail；
- 更新 `test/compact-attempt-bound.test.mjs`（6 条）：上限常量已删除、341 秒属"正常但慢"、
  快速 503 仍重试、慢 503 不重试、不可恢复/中止不重试、常量取值。


## 1.39.0 — 2026-12-03

### 新能力：摘要失败时降级为「无模型应急修剪」——不只是止损，而是真的把上下文压下去

上一版（1.38.0）给压缩尝试加了 120 秒墙钟上限，那是**止损**：不再把回合拖 10 分钟。
但上游 503 时摘要**仍然会失败**，上下文继续涨，最终溢出。本版补上真正的降级路径。

**关键事实**：官方 `@deepseek-ai/dsh-compaction-tool-result-pruner` 的注释原话是
**`Replay-safe, model-free tool-result pruning`** —— 它只替换工具结果文本，**完全不调模型**。
也就是说：摘要（要调模型）会被 503 打死，但修剪不会。

**改动**：L2 摘要失败时（`catch` 分支），先跑一次 `emergencyPrune()`：

- 目标 = `compactThresholdTokens × 0.7`（明显低于当前压力，因为后面没有摘要继续降；也不过压）；
- 走已有的 `pruneSelective`（按需从新到旧剪，压到目标即停），零模型调用；
- 成功则记 warn 日志（剪了几条、多少字符、上游失败原因），**会话继续往下跑**。

**一个必须守住的边界**：应急修剪成功**也照旧计入失败计数**——摘要确实失败了，熔断计数不能被
"剪了一刀"掩盖，否则"上游一直 503"会被误判成健康（初版就是这么错的，两个熔断测试当场抓住）。

### 验证

- `node --test "test/**/*.test.mjs"` → 423 tests / 423 pass / 0 fail；
- 新增 `test/compact-emergency-prune.test.mjs`（5 条）：目标 = compact×0.7、无阈值时压一半、
  目标必须严格低于当前压力、应急修剪成功不清零失败计数、修剪为零时同样不影响计数。

### 还剩下的上游问题（需要 profile 决策）

本版让"上游挂住时上下文仍能降"，但**根因仍是 sub2api 的 503 与 `retryPolicy.mode: "always"`**。
两条建议（都需要改 profile，插件不能代劳）：
1. 把 `llm-pi-ai.retryPolicy` 改成只重试可恢复错误（429/5xx/网络），别把 `CONTEXT_WINDOW_EXCEEDED` 也重试；
2. 给压缩配一条**独立的摘要线路**（官方 compaction-basic 支持 `summarizationProvider` /
   `summarizationModel`）——摘要走另一家 provider，就能躲开单家 503。


## 1.38.0 — 2026-12-03

### 修：压缩尝试没有墙钟上限——一次挂住的 503 能吃掉 6-10 分钟

**现场**（session-6b630cba，2026-12-02，用户报「压缩失败了」）：

| 时间 | 事件 | 耗时 |
|---|---|---|
| 17:18:25 | `compaction/start`（turn 624 step 5 之后） | — |
| 17:31:00 | `compaction/end` **503 Service temporarily unavailable** | **6 分 35 秒** |
| 17:31:01–05 | 又 4 次 start→end(503)（这次是快速失败） | 每次 1-2 秒 |
| 17:31:18 | `compaction/start` | — |
| 17:41:51 | `compaction/end` **503** | **10 分 33 秒** |

整轮 turn 624 从 17:17 拖到 17:41+，期间每一步都被压缩挡住；该会话 `compaction/end` 29 次里
**14 次失败**（5 次 503 + 2 次 aborted + 其余为中断连带），最后一次成功压缩停在 **15:54:59**，
此后 33 个回合、1629 次 `llm/retry` 都没能再压成功。

**根因**：压缩要调模型；当上游**挂住而不是快速失败**时，一次尝试能吃掉 6-10 分钟。
1.35.0 加的「暂时性失败退避重试 3 次」只适合快速失败（几百毫秒的限流窗口）——
失败本身就拖了几分钟时，再重试等于把 6 分钟变 18 分钟。

**改动**（`callEngine`）：

1. **单次尝试 120 秒墙钟上限**（`COMPACTION_ATTEMPT_TIMEOUT_MS`）：到点用 `AbortController` 中止，
   按失败处理，交上层降级；外部 `signal` 仍可提前取消（监听 + 清理）。
2. **慢失败不重试**（`SLOW_FAILURE_MS = 5s`）：只有 < 5 秒的快速失败才退避重试；
   一次尝试耗掉 ≥ 5 秒才失败的，直接抛出——上游在挂时重试只会成倍放大等待。

### 验证

- `node --test "test/**/*.test.mjs"` → 418 tests / 418 pass / 0 fail；
- 新增 `test/compact-attempt-bound.test.mjs`（5 条）：快速 503 仍重试、慢 503 不重试、
  慢失败不因还有次数就再等、不可恢复失败任何情况都不重试、常量取值合理。

### 边界（如实说明）

本版把「一次压缩最多拖多久」从**无上限**收到 120 秒，但它是**止损**不是**修复上游**：
503 是 sub2api 侧的服务不可用（同一晚 6b630cba 与 8aa0c69b 同时中招）。
如果 503 持续，压缩仍会失败——只是不再把回合拖住。


## 1.37.0 — 2026-12-03

### 修：`retryPolicy.mode: "always"` 把「上下文超限」当可重试，重试 1623 次把会话卡死

**现场**（2026-12-03 00:38，**两个会话同时**卡死，用户手动中止）：

| 会话 | 最后回合 | 重试次数 | 最后状态 |
|---|---|---|---|
| 6b630cba | turn 633 step 5 | **1623 次**（10 秒一次） | `turn/end {aborted, user}` |
| 8aa0c69b | turn 157 step 7 | **649 次** | `turn/end {aborted, user}` |

两次的失败完全相同：

```
400 {"error":{"message":"Your request resulted in more tokens than this model's maximum
context length allows. Please reduce the length of the messages or run compaction."}}
code: CONTEXT_WINDOW_EXCEEDED
```

**根因（两层）**：

1. **profile 的 `llm-pi-ai.retryPolicy.mode` 是 `always`**：它把 `CONTEXT_WINDOW_EXCEEDED`
   当成可重试错误。可这个错**永远不可能靠重试成功**——请求本身比窗口大，重试一万次也一样。
   于是 10 秒一轮重试到用户中止（`policyKey: ["always",500,10000,0.1]`）。
2. **L3 溢出恢复收不到这个错**：它挂在 `agent/request-error`，而该事件在 retry 层就被消化了，
   永远不派发。所以插件那套「超限 → 压缩 → 重试」根本没机会跑（同一会话里 93 次 L1 prune
   在跑、27 次 compaction 发生过，但这一轮 0 次）。

**改动**：新增 `session/event` 监听 `onSessionEvent()`——从 `llm/retry` 里识别超限失败并
**主动压缩一次**（同一 agent 同一轮最多 2 次，跨轮重置）。压缩会改变 surface，后续重试的请求
真的变小，才有机会成功；压缩失败只记 warn，不影响 retry 链。

### 验证

- `node --test "test/**/*.test.mjs"` → 413 tests / 413 pass / 0 fail；
- 新增 `test/compact-retry-storm.test.mjs`（5 条）：超限触发、同轮限 2 次、跨轮重置、
  限流类不触发（压缩治不了限流）、非 `llm/retry` 事件不受影响。

### 建议（需要用户决定，本版未改 profile）

把 `llm-pi-ai` 的 `retryPolicy` 从 `always` 改掉，或至少让 `CONTEXT_WINDOW_EXCEEDED` 不参与重试。
插件侧的主动压缩是**兜底**，能救回会话，但每轮仍会先吃几次无效重试——根治要改 profile。


## 1.19.1 — 2026-12-02

### 修：会话到 80%+ 却不自动压缩——压缩只挂在「发请求前」，空闲时不触发

**用户反馈**：`session-8ec2b056` 与 `session-6b630cba` 都超过 80% 上下文，却没触发自动压缩。

**排查结论（读到的事实）**：

| 观测 | 数值 |
|---|---|
| 8ec2b056 | 46,645 事件 / 809 回合；L1 prune 82 次、L2 摘要 17 次、最后一次成功压缩 03:51 |
| 6b630cba | 30,474 事件 / 571 回合；L1 prune 79 次、L2 摘要 13 次、最后一次成功压缩 03:51 |
| 两条会话的 `usage.totalTokens` | **全部为 0** —— sub2api 不回报 usage，只有估算可用 |
| 窗口 | `request/context` 记录 `contextWindow: 1048576`（deepseek-flash） |

按当前策略：阈值 = `min(1,048,576 × 0.8, 1,048,576 − 0 − 65,536)` = **838,861**（即 80%）。
`autoCompact: true` 已开，L1/L2 也确实在跑过——所以不是"没生效"，而是**触发时机不够**。

**根因（机制性）**：自动压缩只挂在 `agent/pre-step`，也就是**只有发出模型请求前才决策一次**。
而这两条会话大量时间处于「等子智能体回报 / 等用户回复」的空闲态——期间没有任何 pre-step，
压力涨到 80%+ 也不会有一次决策，面板就一直停在 80%+ 直到下一次请求。

**改动**：新增 `agent/turn-stopping` 监听 `onTurnStopping()`——回合收尾（即将空闲）时补一次
`runAutoTier` 决策。与 pre-step 共用同一套守卫与阈值：只在 `autoCompact` 打开、未被中止、
有 live agent 时动作；仍走 L1/L2 决策与熔断；任何异常吞掉并记 warn，绝不影响回合收尾。

### 验证

- `node --test "test/**/*.test.mjs"` → 408 tests / 408 pass / 0 fail；
- 新增 `test/compact-turn-stopping.test.mjs`（4 条）：开关打开/关闭、已中止、无 agent 四种组合；

### 边界（如实说明）

本次**没有**改动阈值（仍是官方 0.6 / 0.8）——因为数据不足以证明阈值偏低：
两条会话的 usage 全为 0，压力只能靠估算，而估算口径在官方 `tokenMeter` 里（插件只是消费方）。
如果重启后仍然"到了 80% 不压"，下一步该查的是 `tokenMeter.contextPressure` 的估算值与会话真实请求规模是否一致。

## 1.19.0 — 2026-12-02

### 修：「Compaction could not produce a useful summary」——多数不是压缩逻辑的错

**实测依据**（跨 7 个会话统计近 6 小时的压缩事件）：

| 现象 | 次数 |
|---|---|
| `429 Upstream rate limit exceeded` | 3 |
| `503 Service temporarily unavailable` | 5 |
| `502 Upstream service temporarily unavailable` | 1 |
| `This operation was aborted` / `Request aborted` | 2 |

**近期 9 次压缩失败里 8 次是 429/503**——用户看到的统一文案「could not produce a useful summary」
绝大多数并不是摘要质量差，而是**模型服务当时不可用**；官方只给一次机会（`compactionRetries` 默认 1，
且不为 5xx 单独退避），于是几百毫秒的限流窗口就让整次压缩白费、上下文继续上涨。

**改动**：

1. **暂时性上游失败自动退避重试**（`callEngine`）：429 / 5xx / 连接错误最多试 3 次，
   指数退避 0.8s → 1.6s（带 ±25% 抖动，避免多会话同时重试再次撞限流）；
   **abort / 上下文超窗 / 摘要无用不重试**（重试必然再失败，或用户已主动取消）。
2. **失败原因可见**：新增 `lastCompactionError`（读最近一条 `compaction/end.error` 并分类为
   `UPSTREAM_TRANSIENT` / `OVERFLOW` / `ABORTED` / `SUMMARY_UNUSABLE`），经新 RPC `lastError`
   暴露给浏览器半；手动压缩失败时把「真实原因 + 建议」一起显示，而不是只给一个 code。

### 验证

- `node --test "test/**/*.test.mjs"` → 404 tests / 404 pass / 0 fail；
- 新增 `test/compact-retry.test.mjs`（3 条）：暂时性判据（429/503/502/连接错误 vs abort/超窗/摘要无用）、
  退避指数增长与上限、抖动范围；
- 新增 `test/compaction-diagnosis.test.mjs`（5 条）：四类失败各自归位、互斥且覆盖全部现场错误。

## 1.18.0 — 2026-12-02

### 改：阈值保持官方默认，改为补两处「压缩逻辑」缺口

评估结论：**阈值不应该动**。请求侧已保证摘要请求不超窗（1.17.1），所以"提前压"没有收益、
只有副作用（频繁打断、丢上下文、重复重放历史）；而"更晚压"会让单次压缩更贵更慢、压缩后余量过小。
0.6 / 0.8 是官方默认，有生态验证，维持不变。真正值得修的是下面两处。

**① 压缩效果校验（服务端）**

原来 `compacted: true` 就报成功——但"写了 checkpoint"不等于"把压力降下来了"。
真实会话里出现过连续压 3 次仍在阈值以上：每次只 shadow 掉很小一段，下一回合又触发，白白重放历史。
现在压完立刻再测一次：仍 ≥ L1 阈值 → 记为 `insufficient`，**下一次直接走 `context-overflow` 路径**
（保留节点更少、必然选出更大范围），而不是重复温和的 `pressure`。返回里新增 `afterTokens` / `insufficient`。

**② 预警改双判据（客户端）**

原来只看比例（0.9）。1M 窗口的 10% 是 10 万 tokens，工具密集一轮就能吃掉——等到 90% 才提示等于没提示。
现在 `比例 ≥ warningRatio` **或** `剩余 ≤ 128k tokens` 任一满足就预警。

### 验证

- `node --test "test/**/*.test.mjs"` → 396 tests / 396 pass / 0 fail；
- 新增 `test/compaction-effect.test.mjs`:阈值确为 0.6/0.8/0.9；压后仍 ≥ L1 判不足、已降到位判足够、
  未压成不误判、拿不到测量不误判、等于阈值也判不足（避免边界反复触发）。

## 1.17.1 — 2026-12-02

### 改：**撤回阈值前移**，改为只优化压缩逻辑本身

用户要求：不要把阈值前移（那会让压缩更频繁地打断工作、丢上下文），只优化压缩逻辑。

**撤回**：

- `pruneRatio` 0.5 → **0.6**、`compactRatio` 0.7 → **0.8**（回到官方默认，可按需自行调低）；
- 不再用「提前压」来规避超窗。

**改为在压缩逻辑内部解决「临界点必然超窗」**：

1. **保守估算**（新增 `ESTIMATE_SAFETY_FACTOR = 1.25`）：逐消息估算在中文 / JSON / 代码上会低估
   （4 字符/token 的定点启发式对 UTF-8 中文偏差很大），低估的后果是「预判以为装得下、真正发出时 400」。
   现在预判一律乘安全系数，临界案例被**主动**推去分块，不再赌它能过。
2. **显式路径决策**（新增 `decideSummaryPath`）：`保守估算 ≤ min(可用预算, 单次上限)` 才走官方单次摘要，
   否则直接分块；拿不到预算/估算时保持原行为（交给官方与失败回退）。
3. 保留上一版的**总工作量硬上限（保新弃旧）**：分块摘要输入超过预算时从最旧一端丢弃并注明省略，
   保证压缩在有限次调用内结束、不再因为跑几十轮而超时。

### 验证

- `node --test "test/**/*.test.mjs"` → 393 tests / 393 pass / 0 fail；
- 新增 `test/summary-path.test.mjs`：阈值确为 0.6 / 0.8、安全估算 = 裸估算 × 系数、
  预判（装得下走单次 / 超单次上限分块 / 超可用预算分块 / 无预算时保持原行为）。

## 1.17.0 — 2026-12-02

### 新增：与指挥官模式联动——按指挥链层级使用不同压缩策略

指挥官模式的每一层需要的上下文不同（指挥官要任务清单与待决问题、小组长要任务书与文件路径、
子智能体要最近工作现场）。本版让压缩按层生效，而不是一套阈值压所有层。

**改动**：

- 新增软依赖：通过 `agentPresets.serviceFor(agent, 'commanderCompaction')` 读取 `dsh-commander-mode`
  提供的分层策略；`tierOptions(agent)` 用该层的 `pruneRatio` / `compactRatio` 覆盖全局配置。
  拿不到服务（没装指挥官插件 / 不是指挥官模式）时**完全回退**到用户配置的全局比例。
- 分块摘要新增 `focus`：把该层的「必须保留」要点（`summaryFocus` + `keepNotes`）拼进每一段的指令，
  让段摘要朝同一方向收敛；总摘要仍走官方结构化路径，checkpoint 格式不变。
- 解析失败/服务缺失一律按"没有服务"处理，绝不冒泡（compaction 路径抛错会让整轮不发请求）。

### 验证

- `node --test "test/**/*.test.mjs"` → 389 tests / 389 pass / 0 fail；
- 新增 `test/commander-layer.test.mjs`：有服务时按层覆盖阈值（小组长 0.68 → 680,000 而非全局 0.7 → 700,000）、
  无服务时回退全局配置、`serviceFor` 抛错时按无服务处理。

## 1.16.3 — 2026-12-02

### 修：会话超过 API 限制 / `manual compaction timed out`

**实测依据**（会话 `8ec2b056`，窗口 1,048,576，45,557 事件）：

| 事实 | 数字 |
|---|---|
| compaction 触发次数 | 32 次，其中 **16 次失败**（50%） |
| 失败原因 | `400 ... maximum context length is 1048576 ... 1048988 tokens` ×6、`Connection error` ×6、`summarization truncated at the token cap`、`Maximum call stack size exceeded`、`429`、`This operation was aborted` |
| 最新 usage | **1,032,128 tokens（窗口的 98.4%）** |

**根因两条**：

1. **压缩触发太晚**：默认 `compactRatio = 0.8` 意味着 838,861 tokens 才压缩；而工具密集的一轮
   能增长 20 万 tokens，从 83 万直接冲到 103 万 → 摘要请求（按构造要重放被压历史）自己就顶满窗口，
   必然 400 / 超时。
2. **分块摘要没有总工作量上限**：历史远超窗口时分块摘要要跑十几到几十次模型调用（每段一次、
   段内还会二分重试，上限 32 段 / 48 次调用），累计数十分钟 → 客户端等不到结果 → `manual compaction timed out`。

**改动**：

- 默认阈值前移：L1 微压缩 `pruneRatio` 0.6 → **0.5**；L2 深度压缩 `compactRatio` 0.8 → **0.7**
  （两者都可配、可热更新）。提前压才有余量把摘要请求发出去。
- **分块摘要加快工作量硬上限（保新弃旧）**：当压缩输入超过 `maxSegments × segmentTokens` 时，
  从**最旧**一端整段丢弃，只摘要最新部分，并在 checkpoint 里写清 `[N older line(s) omitted: ...]`；
  段数超上限时继续收敛（有界循环），保证压缩在可接受时间内结束，不再无限重试到超时。
  压缩的目标是"把上下文降到阈值以下"，不是"逐字读完每一行历史"；被省略的内容在摘要里显式标注，不假装覆盖。

### 验证

- `node --test "test/**/*.test.mjs"` → 386 tests / 386 pass / 0 fail；
- 新增 `test/chunked-budget.test.mjs`：超预算时丢最旧内容且段数不超上限；不超预算时行为不变（无省略标记）；
- 阈值断言同步更新（1M 窗口下 L1 500,000 / L2 700,000）。

## 1.16.2 — 2026-11-30

### 唤醒优化：官方 continuation 能唤醒时不发消息；官方瞬时拒绝时先复查 + 短暂重试

用户读会话 `session-2798f18e`（恢复时出现了一条「上一轮因谷峰『高峰暂停』…」消息）后要求：
**当能够调用官方 continuation 唤醒时，不需要再发消息。**

- `wakeAgent()` 在官方第一次失败后不再立刻发消息，而是：
  1. **先复查 Agent 是否已经被自己/别的路径唤醒**（`status !== idle` → 直接结束，不发消息）；
  2. **短延迟（300ms）后再试一次官方 continuation**（边界时刻——刚放开 hold、会话刚从 running
     变 idle——官方偶尔瞬时拒绝，这一下就能救回来）；
  3. 两次都不可用才回退 `agent.followup(...)`（被高峰暂停打断的会话发写明原因的消息，
     只是排队提示发空 retry 消息）。
- 新增可注入的 `officialRetryDelayMs`（默认 300，单测传 0 免等定时器）。

**验证**：单测 **384/384**（新增：官方第一次拒绝、延迟重试接受 → 不发消息；相邻用例更新为
「初次 + 重试各一次」）；`node --check`、locale / 工具名门禁 ✓。

## 1.16.1 — 2026-11-29

### 修复：大会话压缩抛 RangeError（栈溢出）；压力压缩被引擎自身的低估吞掉

**症状**（`session-8ec2b056`，standard 预设，1M 窗口）：

- 手动 `/compact` **4.3 秒**后失败：`compaction/end.error = "Maximum call stack size exceeded"`，
  用户看到「Compaction could not produce a useful summary」；
- 自 2026-11-27 一次成功分块压缩之后，两天里 **0 次自动压缩**（只有 10 次 L1 `compaction/prune`），
  上下文从 ~560K 涨到 1.05M+；期间同一个 400 被 `llm-retry` 重试到 **2,273 次**
  （该 provider 的 `retryPolicy: mode always` 属 profile 配置，本次按用户要求**未改**）。

**根因**：

1. **官方单次摘要在超大输入上抛 RangeError**：surface 约 1,401 节点 / 2,106,389 字符时，
   官方单次摘要路径 4.3 秒内抛 `Maximum call stack size exceeded`（没有写出 `compaction/summary`），
   而**同一份输入走分块摘要是正常的**（离线用官方 `Session` 加载真实日志验证）。
2. **官方引擎的压力判据会再判一次阈值**：插件 1.16.0 已用 `max(估算, provider 上报)` 做决策，
   但 `compactIfNeeded('pressure')` 内部的 `compactPressure` 又用自己的 `tokenMeter.measure()`
   判阈值；低估时直接 `return null`（不写任何事件）→ 插件「决定要压」而引擎「什么都没做」。
3. **1.16.0 的兜底只认「上下文超限」**：`RangeError` 不属于超限，所以没有回退分块，压缩直接被判死。

**修复**：

- 新增「单次摘要输入上限」`DEFAULT_SINGLE_SHOT_MAX_TOKENS = 250,000`：超过就直接分块；
  单段上限从 400K 收敛到 120K（降低踩到提供方/客户端极端路径的概率）。
- 单次摘要抛 `RangeError`（栈溢出）也按「可回退」处理 → 回退分块，并按 **session** 记住，
  后续该会话直接分块，不再每次先花几秒撞一遍。
- 压力路径兜底：插件判 COMPACT 但引擎返回 `null`，且 provider 上报压力 ≥ 阈值 →
  强制 `compactIfNeeded('context-overflow')`（该路径不看阈值）。
- 压缩失败时把 `error.stack` 记到 debug 日志，便于以后定位官方内部路径。

**验证**：

- 单测 **383/383**（新增：超过单次上限直接分块、RangeError 回退与会话记忆、
  压力空转兜底、无提供方证据时不强制）。
- 离线用官方 `Session` 加载真实日志（1,401 节点 / 2,106,389 字符）：分块路径正常产出摘要
  （段上限 120K → 5 段，每段请求估算均 < 1M 窗口）。
- 沙箱真实 Loader + mock provider（用 1.2M 字符 system prompt 把输入顶过单次上限）：
  请求 400 → **没有出现官方单次（full-replay）请求** → 分段摘要 → 结构化总摘要 → 原请求重试 **200**。
- 该会话本身仍需重启 app 后触发一次压缩才会「瘦身」；本轮未改动 profile 的 `retryPolicy`（按用户要求）。

## 1.16.0 — 2026-11-27

### 新能力：400 上下文超限自动触发压缩；压缩请求自身超窗时改用分块摘要

**症状**（用户报，两处现场均已从会话日志核对）：

- `session-8ec2b056`（standard 预设，1M 窗口）turn 440：上游 400
  `... this model's maximum context length is 1048576 tokens, but the prompt contains 1049641 input tokens ...`，
  DSH 记为 `CONTEXT_WINDOW_EXCEEDED`，但**没有任何压缩尝试**——`llm-retry`（`mode: "always"`）
  把同一个请求重试 6 次，最后由用户手动停止；turn 441–443 仍然同样 400。
- 同会话手动 `/compact` 连续失败：`compaction/end.error` 分别是
  `summarization truncated at the token cap (incomplete checkpoint)`，以及 3 次**压缩请求自己**的 400
  （prompt 1,048,988 / 1,049,061 / 1,049,195 tokens，窗口 1,048,576），
  用户看到「Compaction could not produce a useful summary. The attempt is recorded in the session log.」。

**根因**：

1. 官方摘要请求是「把被压缩范围**整段重放** + 压缩指令」，与失败的原请求几乎同尺寸
   （只差一个尾节点与指令，净额约 650 tokens）。会话贴到窗口时，它**按构造必然再超窗**——
   所以「再全量压缩一次」不是"稍微超一点"，而是必然重演同一个失败。
2. 「先剪枝」是官方两条路径的既有第一步，但对本事故无效：该会话 457 条工具结果**全部**
   低于 8K 剪枝阈值（剪枝可释放 0 字符），token 大头是 assistant / user 对话文本
   （900,197 / 753,117 字符，工具结果仅 354,826）。
3. 溢出判据只认 code：同一类「请求超过窗口」在真实日志里被记成两种 code——
   `maximum context length ...` 是 `CONTEXT_WINDOW_EXCEEDED`，而
   `Input too long: model limit N tokens, requested M tokens`、
   `The input is longer than the model's context length` 是 `INVALID_REQUEST`。
4. `agent/request-error` 的监听顺序使溢出恢复没有机会执行（窗口内只看到 `llm/retry`，没有压缩）。
5. 压力压缩也会静默停摆：诊断确认停摆起点是 **turn 426**（首次真实越过 838,860 阈值；turn 396–425 未越线属正常不压），
   此后 18 个回合每一步都越线却没有任何 `compaction/start`。引擎/锁/range 都可排除（同期手动 `/compact` 能写入
   `compaction/start`），最合理的解释是 `tokenMeter.measure()` 的 usage 锚点在 turn 425 前后失效、退回 `chars/4`
   启发式（中文/JSON 低估），于是估算压力低于阈值；而 `autoCompact: true` 时插件守卫又让官方压力路径让路——
   两套保险同时失效（此项为**高度可疑但未最终证实**：宿主机不落盘日志，只能靠决策埋点复核）。

**修复**：

- `lib/compact/overflow.mjs`：新增超限识别。判据 = 规范 code `CONTEXT_WINDOW_EXCEEDED`
  **或** 明确超限文案（覆盖 OpenAI / Anthropic / 网关 / xAI / DS4 等措辞）；
  限流 / 配额 / 认证文案显式排除。
- `lib/compact/summarizer.mjs`：新增分块摘要兜底。预算内走官方单次（保留前缀缓存复用）；
  预算外或单次仍超窗时：消息转纯文本 transcript → 按「窗口 − 摘要输出预留 − 工具 schema −
  指令余量」切段 → 逐段 `ctx.llm.stream` 摘要（8K 输出上限、不带工具 schema/toolHistory）→
  汇总 → 交**官方原 summarizer** 出结构化 checkpoint。段内再次超窗则二分重试（深度 ≤ 6）、
  单条消息超预算则头尾截断；模型调用总次数上限 48，超限直接失败，**绝不写半截摘要**。
- `lib/compact/host.mjs`：在 compaction 引擎实例上包 `summarize()`（官方文档称其为
  「唯一的 subclass 定制点」，与已有 `compactIfNeeded` 守卫同一手法），卸载时恢复；
  `agent/request-error` 改为 `prepend` 注册，保证溢出恢复先于 `llm-retry` 等其他监听器；
  **压力判定取 `max(measure().totalTokens, contextPressure().pressureTokens)`**（提供方实测不会低于真实 prompt 大小，
  只会更早压、不会更晚）；每次决策写日志（tier / reason / total / measured / provider / baseline / pressedBy）
  并进入 `get` RPC 的 `lastDecision`；估算明显低于实测时每 agent 告警一次；诊断接口新增
  `summarizerPatched` 与 `chunkedFallbacks`。
- `lib/context/host.mjs`：手动压缩（面板按钮与 `/compact`）进入前也确保补丁已安装。
- 分块兜底与 `autoCompact` 开关**无关**：即使主动自动压缩关闭，溢出恢复仍会先压缩再重试。

**验证**：

- 单测 **379/379**（新增：真实日志四种超限文案与 code 不一致、限流/配额不误判、
  cause 链与 `LlmError.failure`、分块预算/切段/二分/截断/取消/上限、预算内不改行为、
  非超限错误不被掩盖、`prepend` 注册与补丁恢复、provider 实测压力取大与决策诊断字段）。
- 沙箱真实 Loader 端到端（临时脚本化 mock provider，139 条合成配置）：观测到的请求序列为
  `普通请求 → 200 tool_use`（撑出 ≥3 个 surface 节点）→ `普通请求 → 400 超限` →
  **官方单次压缩 → 400**（复现事故）→ **分段摘要 → 200** → **结构化总摘要 → 200** →
  `重试请求 → 200`。插件只在表层 `replaceGeneration` 前进后才返回 `retry`，
  因此「重试确实发生」即证明压缩事务已提交；首轮沙箱还验证了插件在真实 Loader 里正常激活。
- 端到端未改写真实会话：mock 只替换 provider 端点，压缩仍走官方 `compaction-basic` 的
  事务与锁（`compaction/start` … `compaction/end`），插件只包 `summarize` 与 `agent/request-error`。

## 1.15.6 — 2026-11-27

### 修复：侧边提问会话「无法读取主会话内容」

**症状**：侧边会话里问「主会话里我让你记住的 X 是什么」，模型回「读不到那个会话 / 找不到内容」，
而不是调用会话查询工具去查。

**复现与取证**：

- 在 web 沙箱照常流程（开侧边提问 → 问父会话里的代号）**能成功**，说明工具链本身没问题；
- 于是转向真实环境取证：扫描本机 `~/.dsh/sessions` 里全部会话日志，**没有任何一条侧边会话带
  我们预填的询问提示词文本** —— 说明真实环境里预填这一步静默失败了。

**根因（数据来源单点）**：侧边会话「参考会话 id」的唯一来源是**客户端预填**——
`ensureChild()` 里用 `ctx.conversation.input.requestDraftInitialization()` 把提示词塞进侧边会话
的 composer。这条链路依赖「标签正文挂载成功 + 该会话的 composer 就绪」；只要正文没渲染出来
（历史版本曾因私有 session 子槽声明冲突整块注册失败），预填就**静默丢失**，侧边会话从不知道
要查哪个会话，自然「读不到主会话内容」。用户消息里也没有 id 可推断。

**修复**：把参考会话改为 **Host 侧注入**，与客户端渲染彻底解耦：

- `create()` 创建侧边会话后，取该会话的 live Agent，用 `agent.ctx.effect(() => agent.ctx.systemPrompt.context({…}))`
  注册一条**系统上下文**（`name: dsh-session-enhance:side-ask-reference`、`order: 900`、
  `required: true`、`interpolate: false`）：内容为「参考会话 id + 四个查询工具 + 只读约束」，
  与预填提示词同源（`buildAskContext` 复用 `sideAskPromptDict`，中英文一致）；
- 注册在**该会话自己的 agent scope**：只影响这一个会话，disposer 随 agent 生命周期自动清理；
  `systemPrompt` 缺失时安静降级并在 RPC 结果里如实报告 `contextRegistered.reason`；
- 客户端预填**保留**（用户仍能在输入框里看见并可编辑提示词），但不再是唯一数据来源。

**验证**：

- 取证：新创建的侧边会话日志 `request/header` 里已出现注入段落（参考会话 id + 工具 + 只读约束）；
- **端到端（关键）**：在沙箱里把侧边会话输入框里的预填提示词**清空为 0 字符**，只发一句裸问题
  「我让你记住的代号是什么？」（用户消息中不含会话 id、不含工具名）→ 模型仍思考
  「I need to look at session-740fa9d9…」、实调 `session_overview`（参数为参考会话 id），
  答出 `CODEWORD-8842`；
- 单测 **338/338**（新增：上下文文案同源、create 注册到侧边会话自身 scope、`required`/
  `interpolate` 契约、无 `systemPrompt` 时降级并报告原因）；locale / 工具名门禁通过。

## 1.15.7 — 2026-11-27

### 更正「用户停止」类续跑文案：改为「上一轮被用户暂停」，不再写「被你停止」

用户指出：`RETRY_CONTINUE_TEXT_USER` 写成「上一轮**被你停止**」是错的——这句话是对 Agent 说的，
「你」会被它理解成「这一轮是它自己停的」，语义反了；应明确写**被用户暂停**。

- `RETRY_CONTINUE_TEXT_USER` → 「（上一轮**被用户暂停**。请从中断处继续完成，不要复述已完成的部分。）」；
- 另两种原因保持：应用被关闭/中断（`RETRY_CONTINUE_TEXT`）、谷峰「高峰暂停」（`RETRY_CONTINUE_TEXT_OFFPEAK`）。

**验证**：单测 **338/338**（断言：用户类文案必须含「被用户暂停」，且不得出现「被你停止」）；
`node --check`、locale / 工具名门禁 ✓。

## 1.15.6 — 2026-11-27

### 谷峰组件的自动恢复也统一为「先官方 continuation，再发带原因的消息」

用户指出：既然谷峰的暂停/恢复是走「中断重试」那套机制，恢复顺序也应与之一致——
**先官方 continuation，官方不可用才发带原因的消息**，而不是我之前实现的「先发消息」。

- `wakeAgent()`：去掉「wasInterrupted 先发消息」的特殊分支；改为
  1. `tryOfficialContinuation()`（所有情形统一优先）；
  2. 官方不可用 → `agent.followup(...)`：**被高峰暂停打断过的会话发写明原因的消息**
     （`createPausedContinueMessage`），只是排队提示则发空 retry 消息。
- 于是两条恢复路径（**进入空闲 / 关闭开关**）与**中断重试组件**的顺序完全一致：
  **先官方、后带原因消息**。

**验证**：单测 **335/335**（重写两条用例：① 官方可用 → 只发官方 continuation、不发消息；
② 官方 `session/agent-busy` → 回退消息且正文含「高峰暂停/不是失败」）；`node --check`、
locale / 工具名门禁 ✓。

## 1.15.4 — 2026-11-27

### 更正「中断重试」组件的处理顺序：**先官方 continuation，再发带原因的消息**（谷峰原因也一样）

1.15.3 里我把「中断重试」写成了「谷峰原因直接发带文案的消息、不走官方」——这是错的，用户更正为：

> 该组件的处理顺序是**先尝试官方 continuation 恢复，再发送带原因的消息**；即使中断原因是谷峰
> 「高峰暂停」，也同样先走官方恢复、再发消息。

已按此改回：`createDriveRetry()` 对**所有 cause** 都是「1) 官方 continuation → 2) 官方不可用时
`agent.followup(带原因文案)`」，文案仍按 cause 区分（user / app / offpeak）。

**注意两条路径的差异**（README 已写明）：**谷峰组件自己的自动恢复**是「先发带原因的消息」；
**中断重试组件**是「先官方、后带原因的消息」。两者不要混为一谈。

**验证**：单测 **334/334**（重写两条 driveRetry 用例：① 官方成功 → 不 followup；② 官方失败 →
回退消息且正文含「高峰暂停/不是失败」；③ 无 live agent → `NO_LIVE_AGENT`）；`node --check`、
locale / 工具名门禁 ✓。

## 1.15.3 — 2026-11-27

### 恢复/重试文案按中断原因区分：谷峰暂停要写明「高峰暂停」，不能只说「被中断」

用户要求：中断由谷峰（高峰暂停）造成时，重试或恢复的提示文本必须写明原因，避免智能体误判为失败。

- **谷峰组件**：新增 `OFFPEAK_PAUSED_CONTINUE_TEXT` / `createPausedContinueMessage()`；被暂停打断的
  会话恢复时**先发这条带原因的消息**（「上一轮因谷峰「高峰暂停」而被中断，不是失败。现在高峰已结束，
  请从中断处继续完成…」），followup 不可用才回退官方 continuation（空内容、无原因）。
  这样「进入空闲」与「关闭开关」两条恢复路径都带原因。
- **中断重试组件**：新增 `isOffpeakPause()` 识别 `aborted + hook + offpeak-pause`，记录 `cause: 'offpeak'`；
  文案按原因分流（`continueTextOf`）：用户停止 / 应用关闭 / 谷峰暂停三种各一句；谷峰原因**不走**官方
  continuation（空内容无法表达原因），直接发带文案的 followup。

**验证**：

- 单测 **333/333**（session-enhance）：新增 `isOffpeakPause`、`continueTextOf`、
  `driveRetry('offpeak')` 不走官方 continuation、谷峰恢复文案包含「高峰暂停/不是失败」等断言；
- **真实 e2e**（web 沙箱，装 commander + session-enhance）：指挥官会话高峰暂停后关闭谷峰 →
  沙箱会话日志 seq 26 出现
  「（上一轮因谷峰「高峰暂停」而被中断，不是失败。现在高峰已结束，请从中断处继续完成，不要复述已完成的部分。）」，
  且该轮 `turn/end` reason 确认为 `{kind:'aborted',reason:{kind:'hook',reason:'offpeak-pause'}}`；
- 子代理侧同理（同一条 `wakeAgent` 路径，不区分根会话/子代理）。

## 1.15.2 — 2026-11-27

### 关闭谷峰开关时也恢复「被打断的子代理」（与进入空闲一致）

用户读会话 `session-dd2433a9` 后发现：子代理在 14:00 高峰被谷峰 `cancel` 后，父会话随后收到
运行时的一条 `subagent-settled`（「Background subagent … was stopped before it finished」），
父智能体被迫自己 `session_resume_subagents` 善后。核对日志确认：

- 子代理 turn 1 于 `14:00:00` 以 `aborted + hook + offpeak-pause` 结束（我们的暂停，正确）；
- 父会话一直 hold，这条运行时通知攒在 inbox，直到 **14:25 用户把「空闲会话」切回普通会话**
  唤醒它时才投递出来——所以看起来像"切换开关导致的"；
- **进入空闲时段**时 `reconcile` 会唤醒 `interrupted` 的会话（含子代理）✓；
- **关闭开关**时只 `releaseHold` 了有 hold 的会话，而「运行中被 cancel、没有 hold」的子代理
  只有 `interrupted` 标记 → **不会被唤醒**（缺口）。这就是父智能体必须自己去捞的原因。

修正：`setEnabled(false)` 释放 hold 之后，对「不再被覆盖、没有 hold、但 `interrupted`」的会话
（典型是正在跑的小组长/子智能体）同样 `fireWake`，与空闲恢复走同一条路径（官方 continuation
优先，失败回退空 retry 消息）。于是「关掉谷峰」与「到空闲时间」对子代理的行为一致：**都会自动续跑**。

**验证**：

- 单测 **327/327**（新增：高峰下「运行中被 cancel、无 hold」的子代理，关闭父会话开关后
  `interrupted` 被清空即已唤醒）；
- **真实 e2e**（web 沙箱，14:41 高峰）：新会话让模型派一个 `Start-Sleep 240` 的子代理 →
  开启谷峰 → `diag` 显示父与子都 `held: true, interrupted: true, status: idle`（都被暂停）→
  **关闭谷峰** → 6 秒后父会话 `status: running`（继续推进），14 秒后子代理
  `interrupted: false, status: running`（自动恢复续跑），父会话「2 轮 4 步」继续；
- `node --check`、locale / 工具名门禁 ✓。

## 1.15.1 — 2026-11-27

### 文档：README 去掉版本标注，补齐 1.14.5–1.15.0 的发版 tag

- README 里「三段排列 …… **宽度固定 `103×24`**（1.14.7 起）：」改成直接陈述当前行为（删掉版本前缀）——
  README 只描述当前版本（工作区约定 §12.1）。
- 1.14.5 / 1.14.6 / 1.14.7 / 1.14.8 / 1.15.0 五个版本此前只有版本号、没有发版 tag，本次按 §12.3
  在各自的发版提交上补 annotated tag（`v<version>`，指向该版本最后一次提交，commit 内
  `package.json.version` 与 tag 一致）。历史更早的版本按 §12.3 不追溯。

## 1.15.0 — 2026-11-27

### 「中断重试」扩到应用中断：关应用 / 重启电脑 / 关机后的未完成轮次也能继续

用户要求：适用范围从「只有用户点停止」扩展到也覆盖应用被关闭、电脑重启/关机；提示词改成
「应用被关闭」这类说法，而不是「被用户中断」。

- **识别三种中断形态**：
  1. 用户点停止：`aborted + reason.kind === 'user'`（保持）；
  2. 应用优雅退出：`aborted + reason.kind === 'disposed'`（新增）；
  3. 应用被强制结束：DSH 下次启动重放日志时补写 `turn/end { reason: { kind: 'interrupted' } }`
     （新增，实测确认；本机杀进程复现）；
- **启动扫描兜底**（新增 `scanUnfinishedTurns()` + `pendingTurnOf()`）：Host 启动后读最近
  72 小时内更新过的会话（最多 60 份日志），找出「最后一轮没有 `turn/end`」或「以 interrupted
  结束」的回合，补一条 `cause: 'app'` 的可重试记录；单份日志读失败跳过，不影响其它会话；
- **提示词**：`RETRY_CONTINUE_TEXT` 改为「上一轮因应用被关闭或中断而没有完成。请从中断处继续完成，
  不要复述已完成的部分。」；按钮 tooltip 改为「上一轮没有正常结束（被停止，或应用被关闭）—— 点击继续」；
- 记录快照新增 `cause`（`user` / `app`），便于后续区分展示。

**验证**：

- 单测 **326/326**（新增：disposed / interrupted 判定、`pendingTurnOf` 的未闭合与 interrupted 两种
  形态、启动扫描的时间窗/条数上限/坏日志跳过/已有记录不覆盖；`RETRY_CONTINUE_TEXT` 断言包含
  「应用被关闭」）；
- **真实 e2e**（web 沙箱）：新建会话 → 让模型跑 `Start-Sleep 180` → 任务运行中 `taskkill /T /F`
  杀掉宿主进程（模拟应用被关闭）→ 重启沙箱：日志里出现 `turn/end { reason: { kind: 'interrupted' } }`，
  `diag.storeSize = 1`（启动扫描补记成功），打开该会话后 composer 右侧出现「重试」按钮
  （`data-interrupted-retry="ready"`，tooltip = 新文案）；截图确认；
- `node --check`、locale / 工具名门禁 ✓。

## 1.14.8 — 2026-11-27

### 侧边提问正文多注册两个别名 key + 暴露诊断出口

用户截图反馈：右侧栏「侧边提问」标签打开了，但正文显示「这类内容还没有可用的查看方式」
（右侧栏 owner 的 `tab.unavailable` 兜底 ⇒ 派发 key 没有命中任何正文注册）。

- 正文改为注册 **4 个 key**：`dsh-session-enhance/side-ask`（definition.id，正常路径）、
  `sideask`（tab.kind 兜底）、以及 `side-ask` / `dsh-session-enhance/sideask` 两个别名；
- 新增诊断出口 `globalThis.__dshSideAskDebug = { tabId, kind, bodyModes, failure }`，
  桌面端 F12 Console 里可直接读，判断是「注册失败」还是「派发 key 不匹配」。

**验证**：单测 **321/321**；沙箱（web，加载当前 client.js）实测
`bodyModes: ["session","plain","plain","plain"]`、`failure: null` —— 四个 key 全部注册成功。
桌面端若仍显示兜底，请读 `__dshSideAskDebug`：`failure` 非空 = 注册报错（贴给我），
`bodyModes` 全部有值却仍兜底 = 派发 key 是别的字符串（也请贴给我，我按它补注册）。

## 1.14.7 — 2026-11-27

### 固定 103px + 倒计时居中：既固定尺寸，又没有可见空档

用户要求「又固定又紧凑」。固定宽度下余量必然存在，关键是别让它堆在某一侧：

- 宽度固定 **103px** = padding 16 + 图标 15 + gap 2 + 相位 24 + gap 2 + 倒计时槽 **44px**
  （槽宽按最长文案定：`14h48m` / `59m59s` 实测 43px，留 1px 余量）；
- 倒计时在槽内 **居中**（`flex: 1 1 auto; textAlign: center`）：短文案（`1h20m` ≈ 36.5px）时
  余量左右各约 **2.75px**，而不是像左对齐那样 6px 全堆右侧、或像右对齐那样堆在相位与倒计时之间；
- 宽度、高度、图标与相位位置全部固定，不再随文案抖动（撤销 1.14.6 的自适应宽度）。

**验证**：单测 **321/321**（尺寸断言 103px；布局用例断言 gap 2px、相位 24px、倒计时
`flex: 1 1 auto` + `textAlign: center`、槽宽 44px）；真实 UI 沙箱：`高峰 1h20m`、按钮
**103×24**、图标↔相位 2px、文字两侧各约 2.75px、右侧到边框 ≈11.7px（8 padding + 2.75），
`clipped=false`；截图确认左右对称、无大空档；`node --check`、locale / 工具名门禁 ✓。

## 1.14.6 — 2026-11-27

### 改成内容自适应宽度：消除「高峰」与倒计时之间的固定空档

用户截图指出高峰态 `☀ 高峰 1h28m` 里，「高峰」与「1h28m」之间仍有明显间隔，不够紧凑。

**原因**：上一版用固定 106px，倒计时占 47px 固定槽而文字只有约 37px；左对齐会把余量堆到
文字右侧、右对齐又会堆到「高峰」与倒计时之间——**只要宽度固定，这段约 10px 的余量必然存在**。

**修正**：把按钮宽度改为**内容自适应**（去掉固定 `width`，高度仍固定 24px）：

- 倒计时段 `flex: 0 0 auto`（内容宽），不再撑满固定槽；
- 三段间距 2px，右侧只保留 Pill 内边距；
- 结果：高峰态按钮从 106px 收窄到约 **97.5px**，图标↔相位 = 2px、相位↔倒计时 = 2px，
  左右内边距各 9px；倒计时变长（如 `空闲 14h48m`）时按钮整体加宽，也不会出现省略号。

**代价（如实说明）**：宽度会随文案长度变化（例如 `1h23m` → `59m59s` 时约 1~2px 的差异），
不再是固定尺寸；换来的是三段之间完全没有空档。

**验证**：单测 **321/321**（尺寸用例改为「高度固定、不设固定宽度」；新增「三段紧凑」用例：
gap 2px、相位 24px、倒计时 `flex: 0 0 auto`）；真实 UI 沙箱实测：`高峰 1h23m`、按钮宽
**97.5px**、`icon→phase 2px`、`phase→countdown 2px`、左右 gap 各 9px，截图确认紧凑；
`node --check`、locale / 工具名门禁 ✓。

## 1.14.5 — 2026-11-27

### 倒计时段改为右对齐 + 宽度回到 106px：消掉文字右侧的固定空白

用户截图指出高峰态 `☀ 高峰 1h36m` 右侧仍有一段明显空白，整体不紧凑。

**原因**：固定宽 108px 里，`图标 15 + gap 2 + 相位 24 + gap 2` 是固定段，倒计时段
`flex: 1 1 auto` 吃掉剩余 49px，而 `1h36m` 只有约 37px 且 `textAlign: left` —— 多出的
**约 12px 全部堆在文字右侧**，再叠加 Pill 右内边距 8px，视觉上就是约 20px 空白。

**修正**：

- 倒计时段改 **`textAlign: right`**（两处）：文字紧贴右侧内边距，短倒计时不再在右侧留空，
  实测右侧仅剩 **9px**（= 右 padding 8 + 1px 舍入，与左侧图标距边 9px 对称）；
- 宽度 108 → **106px**（倒计时可用槽 47px；最长 `14h48m` 实测 43px，仍不折叠）；
- 图标与相位位置不变（相位区固定 24px），高度不变。

**验证**：单测 **321/321**（固定尺寸断言 106px；宽度预算断言 47px 且 `textAlign: right`）；
真实 UI 沙箱（高峰态）：`高峰 1h30m`、按钮 `106×24`、文字右侧距边 **9px**、`clipped=false`、
截图确认紧凑；`node --check`、locale / 工具名门禁 ✓。

## 1.14.4 — 2026-11-26

### 文档：清理正文中的本机会话 id 与实测计数

- 「会话 ID 的三种写法」示例改用占位形态（`session-<uuid>` / `<uuid>` /
  `dsh-session-session-<uuid>.zip`），不再出现真实会话 UUID；
- 「先概括、再检索、后精读」里「真实案例：N 个事件 / N 次工具调用 / N 分钟跨度」
  改为不含具体计数的现状表述（「几千个事件、几百次工具调用」）。

无代码改动。

## 1.14.3 — 2026-11-26

### 文档：README 整理为只描述当前版本

- README 去掉版本史、验证 / 回归记录、开发笔记与记录日期，只保留「当前是什么 / 怎么装 /
  怎么用 / 怎么配 / 有什么限制」；能力清单按当前版本重写（5 个组件、6 个工具、全部配置
  字段、RPC 通道与存储路径一个不漏），并保留「加载方式」标记行与新人需要的生效方式；
- 核对 `package.json` 的仓库字段：`repository` / `homepage` / `bugs` 三件套与 `license`
  均指向本仓库（§12.2 要求的「About 跟着包走」）。

无代码改动。

## 1.12.14 — 2026-11-26

### 固定梁谷按钮尺寸：任何状态/文案/倒计时下都是 112 × 24，不再跳动

用户要求：无论关闭/开启、空闲/高峰暂停、文案与倒计时怎么变，按钮宽高都不变。

- 两处梁谷开关（标题栏 chip + 新建页开关）统一改为**固定尺寸 `112px × 24px`**
  （`box-sizing:border-box`、`flex:none`），文案区 `flex:1 + text-align:center`，
  超长才省略；
- 宽度按最长文案留余量：图标 15 + gap 4 + 左右 padding 16 + 「梁谷 60m00s」
  （12px 字号约 68）≈ 103，取 112 留安全余量；
- 关态「梁峰」、暂停「梁谷 46m32s」、空闲「梁谷 空闲」、切换中「梁谷 …」都落在同一尺寸。

**验证**：单测 **302/302**（新增「固定尺寸」用例：chip 与 hero 在 off/paused/idle/busy
四态都断言 `width:'112px' / height:'24px'`）；真实 UI 沙箱逐态实测：hero off `112×24`、
hero idle `112×24`、chip idle `112×24`、hero paused `112×24`（「梁谷 46m43s」）、
chip paused `112×24`（「梁谷 46m32s」），宽高完全不随状态变化；`node --check`、locale /
工具名门禁 ✓。

## 1.12.13 — 2026-11-26

### 梁谷组件的界面统一到 DSH 官方形制（官方 `Pill` + `Tooltip`）

两处梁谷开关（标题栏 chip、新建会话页开关）此前各写各的内联样式，且 chip 仍用元素原生
`title`。本版统一到 primitives 的官方组件：

- **形状**：两处都用官方 `Pill`（24px 胶囊、`border-radius:999px`、12px 字号、
  `bg-layer-2`/`active` 变体），语义色仍走主题 token（暂停 warn、空闲 success、关 muted）；
- **提示**：两处都用官方 `Tooltip`（深色气泡、`role="tooltip"`、`side:'bottom'`、
  `delayMs`、`maxWidth:320`），**彻底移除原生 `title`**；chip 的提示额外带队列条数；
- **图标**：两处共用同一套 `offpeakStatusIcon`（关=太阳、开=弯月+小星星）；
- **文案**：chip 简化为「梁谷 2m32s / 梁谷 空闲 / 梁谷 / 梁谷 …」（图标已表达状态，去掉
  “暂停”二字）；hero 保持用户指定的「梁峰 / 梁谷 X」；
- **修一个实现坑**：Tooltip 的锚点必须是原生元素——直接把自定义组件 `Pill` 交给
  Tooltip 克隆时，ref/指针事件不保证落到真实按钮上（实测气泡不出来）；改为
  `Tooltip > span > Pill` 后恢复正常。

**验证**：单测 **301/301**（chip 与 hero 夹具改为从 Tooltip 子树里取 Pill；断言两处都无
`title`、`side='bottom'`、文案与提示逐字匹配）；真实 UI 沙箱（reload 加载新代码）：
chip 与 hero 都是 `height 24px / radius 999px / font-size 12px / hasTitle=false`；hover
分别出现官方深色气泡「梁谷：高峰暂停 / 将在 12:00 自动恢复 / 队列中 1 条消息…」与
「梁谷：关闭 / 点击开启…」；截图确认与标题栏其它官方控件同一形制。

## 1.12.12 — 2026-11-26

### 开启态图标：弯月 + 右上角小星星（按用户参考图）

用户提供参考图：月亮旁边要有一颗小星星。此前开态只有一条弯月 path。

- 开态图标改为 **弯月（stroke）+ 右上角四角星（fill=currentColor）** 两个 path，15px
  viewBox，视觉上就是「月亮 + 星星」；关态仍是太阳；
- 图标是内联 SVG（primitives 只有 `IconSparkleRegular`，与月亮的描边/尺寸不匹配，故手画）。

**验证**：单测 **301/301**（client 23：开态路径 ≥2 且星星为实心 `fill=currentColor`、关态仍是
`circle` 太阳、Tooltip 仍为 `side='bottom'`）；真实 UI 沙箱把 SVG 临时放大到 96px 截图确认：
弯月 + 右上四角星与参考图一致，官方 tooltip 气泡仍正常；`node --check`、locale/tool-names 门禁 ✓。

## 1.12.11 — 2026-11-26

### 新建页梁谷开关的悬浮提示改用官方 `Tooltip`（深色气泡），不再是系统白底提示

用户截图指出：鼠标悬停时出现的是浏览器/系统默认的 `title` 提示框（白底黑框），与 DSH 界面
风格不一致。核对官方实现：DSH 自己的标题栏按钮用 primitives 的 `Tooltip`
（`packages/client/ui-primitives/src/Tooltip.tsx`，深色气泡 + `role="tooltip"`、`side`/`delayMs`/
`maxWidth` 可配、`white-space: pre-line` 支持换行）。

改动：

- hero 开关**去掉元素原生 `title`**，改为 `P.Tooltip` 包裹（`side:'bottom'`、`delayMs:350`、
  `maxWidth:320`），与官方标题栏按钮同款气泡；
- 提示文案缩短为 1~2 行（官方风格），只回答「现在什么状态 / 点了会怎样 / 何时自动变化」，
  不再塞整段高峰时段规则：
  - 关：`梁谷：关闭` + `点击开启：开启后从这里新建的会话就是梁谷会话。`
  - 暂停：`梁谷：高峰暂停` + `将在 HH:MM 自动恢复`
  - 空闲：`梁谷：空闲` + `将在 HH:MM 自动暂停`
  - 切换中：`梁谷：正在切换…`
- `aria-label` 保留（无障碍），`data-*` 钩子不变。

**验证**：单测 **301/301**（client 23：按钮无 `title` 属性、`Tooltip` 存在且 `side='bottom'`、
四态 label 文案与「自动恢复/暂停 HH:MM」断言）；真实 UI 沙箱：hover 时出现
`role="tooltip"` 深色气泡（关态「梁谷：关闭 / 点击开启…」、开启态「梁谷：高峰暂停 / 将在
12:00 自动恢复」），按钮 `hasAttribute('title') === false`；截图确认与官方风格一致。
`node --check`、locale/tool-names 门禁 ✓。

## 1.12.10 — 2026-11-26

### 文档再修正：桌面应用没有刷新按钮，但 F12 能重载渲染进程

1.12.9 写得过绝（“没有刷新页面入口、只能退出重开”）。用户指出桌面版内置了隐藏的 F12
开发者工具，核对 `E:\deepseek-harness\apps\desktop\src\main.ts`：

- 第 295 行 `webPreferences.devTools: true`；
- 第 1229 行 `{ role: 'toggleDevTools', visible: false, accelerator: 'F12' }`（Windows 窗口菜单，
  生产环境也注册），所以 **F12 可打开 DevTools**；
- 在 DevTools Console 执行 `location.reload()`（或焦点在 DevTools 里按 Ctrl+R）只重载渲染
  进程：重新从磁盘拉 `client.js`，**不重启宿主、不中断当前会话与子代理**。

因此浏览器半改动的推荐生效方式是 **F12 → Console → `location.reload()`**；Host 半改动仍需
重启应用。README 的「生效方式」一节已按此改写。

**验证**：`node --test "test/**/*.test.mjs"` **301/301**；locale 门禁 ✓。

## 1.12.9 — 2026-11-26

### 文档修正：桌面应用没有「刷新页面」，client 改动必须退出应用再重开

用户指出：「我是应用，哪里来的刷新页面」。核对桌面宿主代码（`dsh-desktop-host`）确认：

- 桌面应用**没有注册 Ctrl+R / 重载命令**，也没有通用的「重新加载界面」入口；官方的
  「刷新以加载新版本」只在检测到 **Host 版本变化**时出现，插件自身改 `client.js` 不会触发；
- 因此浏览器半改动在桌面版上的生效方式是**完全退出应用再重开**（托盘常驻时注意彻底退出）；
  `dsh web` 场景才是刷新页面。

本版只改文档：
- README 新增「生效方式（桌面应用没有刷新按钮）」一节，分 Host 半 / 浏览器半 / 纯数据三类；
- 把正文与升级说明里 9 处「刷新页面」改为「桌面版重开应用 / 浏览器版刷新页面」的准确表述；
- 组件表里删掉 1.12.5 已移除的 `createLiangguSession` 端点描述，改为新建页「梁谷」开关。

**验证**：`node --test "test/**/*.test.mjs"` **301/301**；locale / 工具名门禁 ✓。

## 1.12.8 — 2026-11-26

### 新建页梁谷开关的显示重做：关=太阳+「梁峰」，开=月亮+「梁谷」+剩余时间/空闲

用户反馈按钮显示仍不对（此前是「面板图标 + 只有数字」）。按要求重做：

- **关（未启用）**：太阳图标 + 文字「梁峰」（次要文字色、无底色）；
- **开（梁谷）**：月亮图标 + 文字「梁谷」，后面跟剩余时间（如 `1h12m`）或「空闲」；
  暂停态琥珀色、空闲态绿色（沿用 chip 的语义色）；
- 两种状态都**始终显示文字**，不再出现“只有数字/只有图标”无法辨识的情况；
- 太阳/月亮是内联 SVG（primitives 没有这两个图标），15px、`currentColor`、1.2 描边；
- 行为不变：点击只 toggle（不建会话、不导航、不弹 Toast）。

**验证**：单测 **301/301**（client 23：关态文字「梁峰」+ 太阳 `circle`、开态「梁谷 3h05m」+
月亮 `path`、空闲「梁谷 空闲」、busy「梁谷 …」）；真实 UI 沙箱：关态截图「☀ 梁峰」、
点击后「☾ 梁谷 1h12m」（琥珀 pill）、再点可关；`node --check`、locale/tool-names 门禁 ✓。

## 1.14.2 — 2026-11-26

### 收紧段间距 + 加宽 2px：`空闲 14h48m` 这类长倒计时不再被省略号折叠

用户截图反馈「空闲 14h51…」被折叠。原因是 106px 宽里两处 4px gap 占掉 8px，倒计时只剩
43px，而 `14h51m` 实测约 43px 且浏览器取整后放不下。

- 段间距（Pill 的 `gap`）从 4px 收到 **2px**（两处，共省 4px）；
- 固定宽度 106 → **108px**（倒计时区从 43px 增到 **47px**；实测 `14h48m` 宽 **43px**，
  47px 有余量、不再折叠）；
- 高度、相位区 24px、图标与相位的 x 坐标都不变（仍满足「图标/相位位置不随状态变化」）。

**验证**：单测 **321/321**（固定尺寸断言 108px；新增「宽度预算」用例：gap 2px、倒计时区
≥47px、倒计时段可伸缩且保留省略号兜底）；真实 UI 沙箱：`空闲 14h48m` 完整显示
（状态区 `scrollWidth = clientWidth = 47`、文本实测 43px、`clipped=false`），按钮 `108×24`，
截图确认；`node --check`、locale / 工具名门禁 ✓。

## 1.14.1 — 2026-11-26

### 降低节假日自动更新的复查频率（6 小时 → 每天检查一次、7 天 TTL）

用户反馈复查太频繁：官方放假安排一年只发布一次，没必要高频请求。

- 缓存 TTL：24 小时 → **7 天**（`HOLIDAY_CACHE_TTL_MS = 7d`）；7 天内不再发任何请求；
- 定时器：每 6 小时 → **每 24 小时一次本地检查**（只比较 `fetchedAt`，不请求；超过 7 天才抓）；
- 启动后 3 秒的那次检查保留（同样受 TTL 约束）；
- 结果：全年真实网络请求从 ~1460 次降到 ~50 次量级。

**验证**：单测 **320/320**（新增「刷新频率」断言：TTL 恰为 7 天且不小于 1 天）；`node --check`、
locale / 工具名门禁 ✓。

## 1.14.0 — 2026-11-26

### 法定节假日表自动更新（插件自己联网，不经过 AI）

用户要求：节假日安排不要每次手动改代码/靠 AI 搜索，改成自动更新。

- 新增 `lib/offpeak/holidays-fetch.mjs`：多源抓取 + 结构校验 + 本地缓存 + 合并规则；
  - 源 1：[timor.tech](https://timor.tech/api/holiday) `/api/holiday/year/<年>/`（免费、无 key，
    只取 `holiday: true` 的休息日，忽略调休补班）；
  - 源 2/3：`holiday-cn`（GitHub `NateScarlet/holiday-cn`，每日抓国务院公告）的
    jsDelivr / raw.githubusercontent 镜像（只取 `isOffDay: true`）；
  - 每个源都校验「年份匹配 + 日期真实存在 + 天数在 10~60 之间」，全部失败返回 `null`
    并保留内置/上次缓存（**失败不改变任何行为**）；
- 缓存：`<DSH_HOME>/dsh-session-enhance/holidays-cache.json`（`{version, fetchedAt, source,
  years}`，24 小时 TTL；损坏/版本不符自动忽略）；启动 3 秒后抓一次、之后每 6 小时复查；
- 合并规则：`autoHolidays`（新配置，默认开）+ `holidays` 仍是内置默认值 → 内置表 ∪ 抓取结果；
  用户**显式改过 `holidays`**（含空串 = 不豁免）→ 只用配置，自动更新不覆盖用户意图；
- 抓取成功后 `controller.refresh()` 立即重算边界与 hold（跨年/节假日翻转当天即时生效）。

**验证**：

- 单测 **319/319**（新增 10 例：timor/holiday-cn 解析、补班日忽略、日期/天数校验、多源回退、
  全失败返回 null、缓存往返与损坏容错、合并规则、HTTP 超时 abort 回退、源清单 HTTPS）；
- 真实 headless 沙箱（`gufeng-auto`）：插件启动后自动抓取成功，缓存文件实际写出
  `source: "timor"`、`2026: 33 天`、`2027: 29 天`（与内置表一致），任务正常运行（AUTO-OK）；
- `node --check`、locale / 工具名门禁 ✓。

## 1.13.8 — 2026-11-26

### 节假日表补上 2027 年（国办发明电〔2026〕10号）

用户要求更新 2027 年假期表。默认节假日表从 2026 单年扩展为 **2026+2027 两年共 62 天**：

- **2027**（依据国务院办公厅 2026-11-05 发布的国办发明电〔2026〕10号，见
  [gov.cn 通知](https://www.gov.cn/zhengce/content/202611/content_7085101.htm)）：
  元旦 01-01..01-03、春节 02-05..02-13、清明 04-03..04-05、劳动 05-01..05-05、
  端午 06-09（单日）、中秋 09-15（单日）、国庆 10-01..10-07，共 29 天；
- 2026 部分保持（33 天），合计 62 天；配置页 `holidays` 默认值随之变长。
- **调休补班日不参与判定**（用户明确）：本插件按官方「周一至周五（不含法定节假日）」口径，
  补班的周六/周日仍是周末 → 空闲；不新增 `workdays` 之类字段。

**验证**：单测 **309/309**（`offpeak-window` 15 例新增 2027 断言：春节 02-05/02-13 空闲、
02-15 恢复高峰、国庆 10-01 空闲 / 10-08 恢复、端午 06-09 与中秋 09-15 单日空闲；默认表 62 天、
最后一天 2027-10-07；`entries`/`controller`/`rpc` 的默认节假日天数同步为 62）；`node --check`、
locale / 工具名门禁 ✓。

## 1.13.7 — 2026-11-26

### 空闲→高峰的倒计时用 ⏳ / ⏰ 体现紧迫感

用户要求：从空闲到高峰的倒计时要参考高峰到空闲的倒计时（同一格式、同样带紧迫动效），
但要体现紧迫感，用 ⏳ 这类 emoji（最后 10 秒改用闹钟 ⏰）。

- **高峰 → 空闲**（即将恢复）：≤60s `🎉`、≤10s `🎊`（节庆感，保持）；
- **空闲 → 高峰**（即将暂停）：≤60s `⏳`、≤10s `⏰`（紧迫感）；
- 两者沿用同一套 `urgent`（1s 呼吸）/ `final`（0.45s 加粗）动效与 `formatOffpeakCountdown` 格式。

**验证**：单测 **309/309**（emoji 断言按相位区分：高峰 37s/9s→`🎉/🎊`，空闲 59s/1s→`⏳/⏰`）；
真实 UI 沙箱构造「空闲→高峰」窗口：`空闲 1m15s` → **`空闲 ⏳ 30s`**（`data-offpeak-urgent="urgent"`、
`animationName=dsh-offpeak-urgent-throb`、`1s`）→ **`空闲 ⏰ 4s`**（`final`、`0.45s`），
说明格式与紧迫感都和高峰→空闲一致；`node --check`、locale / 工具名门禁 ✓。

## 1.13.6 — 2026-11-26

### 谷峰插件悬浮提示改成「状态含义 + 点击行为 + 切换时刻」

用户反馈：胶囊下方黑色提示框「谷峰插件：高峰 / 将在 18:00 切换为空闲」不够直观。现在按
「这个状态对 AI 调用意味着什么 → 点击会怎样 → 何时自动切换」重写：

- **未选中（普通会话）**：「普通会话：不受谷峰限制，AI 调用照常」/「点击设为「空闲会话」：
  高峰暂停、空闲运行」；
- **高峰（选中）**：「高峰时段：已暂停 AI 调用（消息会排队）」/「将在 HH:MM 进入空闲，并自动恢复」/
  「点击可取消「空闲会话」」；
- **空闲（选中）**：「空闲时段：AI 调用正常运行」/「将在 HH:MM 进入高峰，并自动暂停」/
  「点击可取消「空闲会话」」；
- 暂停且有排队时仍追加「队列中 N 条消息，空闲时段开始后自动处理」。

**验证**：单测 **309/309**（词典与三条提示断言更新）；真实 UI 沙箱悬停（页面内派发 mouseenter
让官方 Tooltip 显示，截图确认）：气泡三行 = 「高峰时段：已暂停 AI 调用（消息会排队）」
「将在 18:00 进入空闲，并自动恢复」「点击可取消「空闲会话」」，可读且不溢出；`node --check`、
locale / 工具名门禁 ✓。

## 1.13.5 — 2026-11-26

### 修正谷峰插件按钮配色：背景按相位橙/绿，边框选中浅灰、未选中白色

按用户最终口径修正 1.13.4 的配色：

- **背景**：高峰 = **橙色底**（`warn-tertiary` token，实测 `rgb(254,245,231)`）、空闲 = **绿色底**
  （`success-tertiary`）；内部图标/文字沿用语义色（高峰橙 / 空闲绿），不随选中变化；
- **边框**：选中 = **浅灰**（`#d0d3d8`，实测 `rgb(208,211,216)`）；未选中 = **白色**
  （`#ffffff`，实测 `rgb(255,255,255)`）；
- **未选中也有倒计时**：`offpeakCountdownOf` 去掉 `enabled !== true` 的早退，普通会话同样显示相位
  + 倒计时（用户要求「无论是否选中都应该有倒计时」）。

**验证**：单测 **309/309**（背景按相位 token、边框浅灰/白色、未选中也显示倒计时）；真实 UI 沙箱：
高峰选中 = 背景 `rgb(254,245,231)` + 边框 `rgb(208,211,216)`；高峰未选中 = 同背景 + 边框
`rgb(255,255,255)`，两者文字都显示「高峰 1h41m」；空闲绿色背景由单测覆盖（真实窗口未再切换验证，
如实说明）；`node --check`、locale / 工具名门禁 ✓。

## 1.13.4 — 2026-11-26

### 更名「谷峰插件」；按钮改为「相位 + 倒计时」，点击把会话设为空闲会话；选中只切黑白框

用户重定义了这个组件：

- **组件名**：「梁谷」→ **「谷峰插件」**（locale 标题/描述、界面文案、README 全部更新）；
- **按钮内部**：始终显示「**相位 + 倒计时**」——
  - **高峰**：太阳 +「高峰」+ 倒计时（到空闲开始），**橙色**（沿用原来选中时的 warn 语义色）；
  - **空闲**：弯月+星 +「空闲」+ 倒计时（到高峰开始），**绿色**（success 语义色）；
  - 倒计时 >1h `3h05m`、1min~1h `12m34s`、<1min `37s`；≤60s 加 🎉/🎊 与呼吸动效；
- **点击右上角按钮 = 把当前会话设为「空闲会话」**（再点取消）：语义仍是「高峰暂停、空闲运行」，
  但界面上不再叫开关/启用，而是「空闲会话」；新建会话页开关同理（点击 = 把这个新建会话设为空闲会话）；
- **选中/未选中只切「框」的黑白款**：选中 = 深色边框，未选中 = 浅色边框；**内部相位色
  （高峰橙 / 空闲绿）与内容不随选中变化**（用户明确：内部始终沿用原来选中时的样式）；
- **未选中（普通会话）也显示相位 + 倒计时**：`createOffpeakControl` 的 tick 不再要求 enabled；
- 三段布局保持：图标 + 相位（固定 24px）+ 倒计时（固定起点），尺寸固定 `106×24`；
- 移除不再使用的旧词条（`offpeak.title.*` / `offpeak.chip.off|paused` / `lianggu.*` 等）。

**验证**：

- 单测 **309/309**（新语义：高峰/空闲文案、内部橙/绿、框黑/浅、未选中也显示倒计时、emoji、
  三段布局、紧迫动效、只读继承、失败 Toast）；
- 真实 UI 沙箱四组合：
  - 高峰选中/未选中：内部橙 `rgb(221,134,41)`；边框 `rgb(20,23,26)` / `rgba(0,0,0,.1)`；
  - 空闲选中/未选中：内部绿 `rgb(34,197,94)`；边框同上黑/浅；
  - 四种均 `106×24`，截图确认；
- `node --check`、locale / 工具名门禁 ✓。

## 1.13.3 — 2026-11-26

### 审计新建页开关与标题栏 chip：修「hero 失败无 Toast」与 aria 不一致

用户要求检查两处梁谷按钮的样式与逻辑。逐项核对后确认：尺寸（`106×24`）、圆角、字号、
三段布局、图标/名称/状态文案、emoji、动效、Tooltip、只读规则、capability 隐藏、同一控制器
与去重（`toggling` 防连点）均一致；**发现并修复两处问题**：

1. **新建页开关失败时没有反馈（真 bug）**：`createOffpeakControl.toggle` 失败 / 未落盘时会写
   `notice`，标题栏 chip 会据此弹 Toast，但新建页开关的渲染漏了这一段——用户点了失败什么都
   看不到。现在 hero 与 chip 一样渲染 `P.Toast`（同一 `notice`、`sequence` 当 key、`onDone`
   清对应那条），并补了点击守卫（busy/只读时 early return）。
2. **无障碍名称不一致**：chip 的 `aria-label` 取提示文案首行（如「梁谷：高峰暂停」），
   hero 用的是固定文案。现在统一为提示文案首行。

**核对结果（样式）**：两处都是官方 `Pill` 106×24、`border-radius:999px`、12px 字号、
无原生 `title`；真实 UI 沙箱同一会话实测——新建页 `梁谷3h16m`（106×24）与标题栏
`梁谷3h16m`（106×24）逐项一致。

**核对结果（逻辑）**：两处共用 `createOffpeakControl`（同一次 `setEnabled` RPC、同一轮询/
倒计时、同一防连点）；状态语义一致（关/暂停/空闲/busy）；只读会话 chip 置灰而 hero 隐藏
（有意差异）；组件停用（405）两处都隐藏；失败/未落盘现在两处都有 Toast。

**验证**：单测 **310/310**（新增：hero 失败渲染 Toast + `onDone` 清 notice；既有只读/emoji/
三段布局用例继续覆盖）；真实 UI 沙箱并排核对尺寸与文案；`node --check`、locale / 工具名门禁 ✓。

## 1.13.2 — 2026-11-26

### 倒计时最后 60 秒在状态前加节庆 emoji（🎉 / 🎊）

用户要求：`梁谷 57s` 这种临近结束的状态要加类似新年倒计时的 emoji。

- 暂停态剩余 **≤60s**：状态段显示 `🎉 57s`；剩余 **≤10s**：`🎊 8s`（更喜庆）；
- 其余状态（关/空闲/普通倒计时/busy）一律不加 emoji，保持安静；
- 宽度不变：实测状态区 43px 下 `🎉 57s` = **37.79px**，仍在 43px 内，按钮整体保持
  `106×24`、不截断（`scrollWidth=clientWidth=43`）；
- emoji 与 `urgent`/`final` 呼吸动效同时生效（节庆感 + 倒计时感）。

**验证**：

- 单测 **309/309**（新增「节庆 emoji」用例：37s/59s→`🎉`、9s/1s→`🎊`、61s→`1m01s` 无
  emoji、空闲/关/busy 无 emoji，chip 与 hero 都覆盖）；
- 真实 UI 沙箱：配置高峰到 14:28，`梁谷 🎉 41s`（`data-offpeak-urgent="urgent"`）、按钮
  `106×24`、状态区 `scrollWidth=clientWidth=43` 不截断；窗口结束后恢复 `梁谷 空闲` 无 emoji；
  截图确认 `梁谷 🎉 41s` 显示正常；
- `final`（🎊）级别由单测覆盖，真实窗口只抓到 urgent（如实说明）；
- `node --check`、locale / 工具名门禁 ✓。

## 1.13.1 — 2026-11-26

### 梁谷开关改成「图标 + 名称 + 状态」三段固定布局（图标与名称不随状态移动）

用户要求：按钮里要有图标、文字、状态三段，且**图标和文字的位置不随状态变化**（此前名称与
倒计时拼成一段居中，倒计时/空闲文字变化会让文字左右移动）。

- Pill 内部拆成三段固定结构：**图标（15px）+ 名称（固定 24px，不参与伸缩）+ 状态（固定起点
  的剩余空间，43px，左对齐、等宽数字）**；
- 宽度相应定 **106px**（16 padding + 15 图标 + 4 gap + 24 名称 + 4 gap + 43 状态），
  高度仍 24px；状态文字变化只在最右侧 43px 区域内变化，图标与名称的 x 坐标不变；
- 文案语义：名称段 chip 恒为「梁谷」、hero 关态为「梁峰」/开态「梁谷」；状态段为
  `3h52m` / `空闲` / `…` / 关态空串（不再把「梁谷」重复进状态段）。

**验证**：

- 单测 **308/308**（新增「三段布局」用例：chip 与 hero 四态都断言 children 为
  图标 + 24px 名称 + `flex:1 1 auto` 状态段，且名称段在状态间不变）；
- 真实 UI 沙箱逐态实测（真实 Chrome）：

  | 状态 | 图标 left | 名称 left | 名称宽 | 状态段 left |
  |---|---|---|---|---|
  | 关（梁峰） | 661.5 | 680.5 | 24 | 708.5 |
  | 暂停（梁谷 3h52m） | 661.5 | 680.5 | 24 | 708.5 |
  | 关（再切回） | 661.5 | 680.5 | 24 | 708.5 |
  | 空闲（梁谷 空闲） | 661.5 | 680.5 | 24 | 708.5 |

  即图标与名称位置在四种状态下**完全一致**，按钮整体 `106×24`；
- `node --check`、locale / 工具名门禁 ✓。

## 1.13.0 — 2026-11-26

### 子智能体同步主会话的梁谷状态（只读）；倒计时不足 1 分钟显示 `37s`

**子智能体只读继承（用户要求）**：主智能体设置梁谷后，子智能体**同步该状态且不能修改**。

- Host：`status(sessionId)` 对 `session.header.origin === 'subagent'` 的会话改为**继承判定**——
  沿祖先链找是否有启用者：`enabled` / `paused` 与主会话一致，`enabledSource='parent'`，
  新增 `readOnly:true` 与 `inheritedFrom`（直接父会话 id）；子智能体自己的 store 记录被忽略；
- `setEnabled` 对子智能体会话**不写 store、不下发改动**，返回 `readOnly:true / applied:false`；
  RPC 层转成 `READ_ONLY_INHERITED` 错误（"state is inherited from the parent session and is
  read-only here"）——绕过界面直接调 API 也改不了；
- 客户端：子智能体会话的 chip **置灰不可点**（`data-offpeak-read-only=true`），悬浮提示追加
  「状态继承自主会话，在子智能体会话里不能修改。」；新建页开关在只读会话里直接隐藏；
- 边界：只认 `origin === 'subagent'`（普通 fork 带 `parentSession` 但不锁只读）；判定需要
  同步读到 header（live Agent），读不到时按普通会话处理，不会误锁。

**倒计时格式（用户要求）**：不足 1 分钟**省略 `0m`**，显示 `37s` / `59s`（此前是 `0m37s`）；
1 分钟~1 小时仍是 `12m34s`，1 小时整点 `60m00s`，超过 1 小时 `3h05m`。

**验证**：

- 单测 **307/307**（controller 31：新增「子智能体同步且只读」——继承父启用、忽略自身记录、
  `setEnabled` 返回 applied:false 且 store 不变、父关后同步关闭仍只读；「普通 fork 不受影响」；
  RPC 11：`READ_ONLY_INHERITED` + 普通会话对照组；client 26：只读 chip 置灰/提示/点击不
  toggle、hero 隐藏；倒计时边界 59s/42s/5s→`59s/42s/5s`，0/999ms→`0s`）；
- 真实 UI 沙箱：父会话开启梁谷 → 模型实派子代理（`1 个子智能体`）→ 从页面调 `diag`：
  子会话 `enabled:true / enabledSource:parent / readOnly:true / inheritedFrom:父会话`、
  `covered:true`；`setEnabled(子会话,false)` 返回 **`READ_ONLY_INHERITED`**；`status` 同样只读；
  倒计时实测 `梁谷 1m52s` → `梁谷 57s`（无 `0m`）并带 `urgent` 动效；
- `node --check`、locale / 工具名门禁 ✓。

## 1.12.16 — 2026-11-26

### 梁谷按钮宽度收紧到 105px；倒计时最后 60 秒带动效

**宽度收紧（用户要求）**：在保证「梁谷 60m00s」这类最长文案不截断、不抖动的前提下，把固定
宽度从 112px 收窄。做法是**实测**而不是估算：官方 Pill 字体 12px 下，最长文案
「梁谷 60m00s」= **68.59px**，加图标 15 + gap 4 + 左右 padding 16 = **103.59px**；
取 **105px**（约 1.4px 余量）。真实页面验证：`梁谷 5m18s` 的文本区 `scrollWidth =
clientWidth = 70`，把文本临时改成「梁谷 60m00s」仍是 70px、`clipped=false`；按钮整体
`105×24`。

**倒计时紧迫感（用户要求）**：剩余 **≤60 秒** 时不再静态显示，而是出现「倒计时」的动效：

- 新增 `data-offpeak-urgent` 钩子（两处开关共用）：`urgent`（≤60s）/ `final`（≤10s）；
- 样式：`urgent` 用 1s 呼吸动画（内描边亮/暗 + 透明度 1→0.66 的节奏），`final` 加快到
  0.45s 并加粗数字；数字用 `font-variant-numeric: tabular-nums`，每秒跳动时宽度不抖；
- 只在**暂停态且剩余 > 0** 时生效；关/空闲/普通倒计时完全静态（不干扰）；
- `prefers-reduced-motion: reduce` 下关闭动画，保留静态强调。

**验证**：

- 单测 **303/303**（新增固定尺寸断言改为 105px；新增紧迫级别用例：60s/59s→`urgent`、
  10s/9s→`final`、0s/61s/120s→无钩子；hero 同样覆盖）；
- 真实 UI 沙箱：`梁谷 5m18s` 时无钩子、宽度 `105×24`；等到 `梁谷 0m37s` 时
  `data-offpeak-urgent="urgent"`、`animationName=dsh-offpeak-urgent-throb`、
  `animationDuration=1s`，宽度仍 `105×24`；`final` 级别由单测覆盖（真实窗口只抓到 urgent，
  如实说明）；
- `node --check`、locale / 工具名门禁 ✓。

## 1.12.15 — 2026-11-26

### 侧边提问的界面统一为 DSH 官方风格

侧边提问原先用自写内联样式（独立的分组浮层、自绘图标、自定义状态栏），与官方组件观感不一致。
现在四处界面全部对齐官方实现：

- **选中文字的合并弹层**：两个动作各自是官方 Quote 那种**药丸按钮**（`var(--dsw-alias-button-floating-fill)`
  + `var(--dsw-elevation-panel)` + 999px 圆角 + `var(--dsw-font-xs-13)`），不再自绘分组容器与阴影；
  「侧边提问」带官方图标。
- **标题栏入口**：改成官方标题栏同款 **28px 圆形图标按钮**（`--dsw-alias-label-tertiary` 图标色、
  hover `--dsw-alias-interactive-bg-hover`），不再是带文字的 `P.Button`。
- **标签正文状态栏**：用官方右侧栏 title-row 的底与分隔（`--dsw-specific-sidebar-fill` +
  `0.5px solid var(--dsw-alias-border-l3)` + `--dsw-font-xs-13`），「保留」按钮沿用官方 `Button`。
- **图标**：改用 `@deepseek-ai/dsh-client-ui-primitives` 的官方图标 `IconNewChatOutlineRegular`
  （guide 卡片、标题栏入口、弹层动作三处一致）；部署里没有该导出时回退到内置 SVG。
- 手写 bundle 没有 CSS module，样式按本包既有做法插入一张 `<style>`（`data-dsh-enhance-side-ask-style`），
  卸载时移除；全部颜色/字体都走官方 token，并给了兜底值。

## 1.12.7 — 2026-11-26

### 侧边提问入口不再「按记录隐藏」：弹层始终「引用文本 + 侧边提问」，标题栏始终有按钮

**背景**：1.12.6 查明正文注册失败会中断后续注册，使合并弹层退回官方 message-quotes ——
而官方「引用」的中文文案**恰好就是「引用文本」**，所以现象看起来像「弹层里少了侧边提问」，
其实那一页里我们的文字交互注册根本没执行。

**改动**：

- 去掉「本会话已登记为侧边会话就隐藏提问入口」的规则（`isChild` 不再参与显示判定）。
  记录表在浏览器本地、状态不可见，一旦某个正常会话被记过，它的入口就永久消失——比允许嵌套更糟。
- 标题栏「侧边提问」按钮同样不再隐藏。
- 后果：任何会话（包括侧边会话）都能再发起侧边提问（会新建一个引用它的子会话），行为一致可预期。

## 1.12.6 — 2026-11-26

### 修复：侧边提问标签页显示「这类内容还没有可用的查看方式」

**现象**：右侧栏引导页的「侧边提问」卡片能出现（tab 类型注册成功），但点开后正文是 owner 的
通用 fallback（`tab.unavailable`）；同一页面里选中文字的合并弹层正常（说明其它注册成功）。

**根因**：正文走 `sidebar.right.pane.tab` 这个 **keyed** 槽，右侧栏按
`entryKey = definition?.id ?? tab.kind` 派发。原实现只注册了 `key = 'dsh-session-enhance/side-ask'`，
一旦在位的类型 id 与它不同源（旧标签、组件被重复加载、或类型注册与本模块不同源），派发的 key
就落到 kind，正文 key 命不中 → 显示 fallback。另外该注册只包了一层 `slots.inject`，注册本身
抛错时既不会降级也不会留日志。

**修复**：

- 正文**同时注册两个 key**：`dsh-session-enhance/side-ask`（正常路径）与 `sideask`（kind 兜底），
  任一派发方式都能命中；
- 注册逐步 `try/catch`：带私有 session 子槽（框架据此注入 `SessionProvider`）失败时，**降级为
  不带子槽的同一组件**——显示可读的「本部署没有侧栏会话组件」提示，而不是空白/通用 fallback；
- 注册完成后 `console.info('[dsh-session-enhance] side-ask tab body registered', …)`，
  失败时 `console.error` 带上 key 与原始错误，便于下次直接定位；
- 新增 `test/sideask-client.test.mjs` 覆盖：两个正文 key 都被注册、带 session 子槽声明、
  组件行停用（405）时全部撤销。

## 1.12.5 — 2026-11-26

### 新建页按钮改成「梁谷开关」；重启后自动恢复；中断重试官方优先

**按钮语义修正（用户要求）**：新建会话页「标准模式」右侧那个方形按钮，不再是「点一下创建
会话」的自定义动作，而是**和右上角「梁谷」chip 完全一样的开关**：

- 点击只切换当前（新建页空白）会话的梁谷开关：**不创建会话、不导航、不弹 Toast**；
- 开关打开时，这里新建出来的会话**一定就是梁谷会话**（新建页的空白会话 id 就是即将创建的
  会话，直接写开关即可）；
- 显示与 chip 一致：关闭时只显示图标；开启时显示剩余时间（`2h13m`）或「空闲」；
  图标仍是页面右上角方形按钮的同款镜像图标，右上角原按钮保留；
- 删除了 6.2.x 的 `createLiangguSession` Host 端点与 `lib/offpeak/create.mjs`
  （不再由界面代建会话，避免“先在后台建会话、再想办法导航”这条不可靠路径）。

**重启/关闭应用后自动恢复**：梁谷会话在高峰暂停期间排队（官方 durable inbox）的消息，在
应用重启、会话重新打开（`agent/created`）时：

- 若当前是空闲时段且 inbox 有 pending 输入 → 用**官方 continuation 优先**的方式唤醒
  （`sessionController.prompt({ content: [] })`），官方不可用再回退到「中断重试」的空
  retry 消息（`agent.followup`）；
- 若当前是高峰 → 继续 hold，不唤醒；同一 agent 只唤醒一次，不重复 followup。

**「中断重试」组件优化（用户要求）**：点击重试时**先走官方 continuation**
（`sessionController.prompt` 空 content，即官方「继续生成」语义），官方可用时不注入任何
提示词；只有官方不可用/抛错时才回退到一段提示词（`agent.followup` 现有文案）。两条都失败
才向界面报错。

**验证**：

- 单测 **301/301**（client 23：开关四态渲染、点击只 toggle 且不建会话/不导航/不弹 Toast、
  隐藏占位、图标镜像；controller 29：重启延迟复查「仍空闲→注入官方 continuation」「延迟内
  Agent 自己跑起来→不注入」、高峰只 hold、打断场景官方优先/官方忙回退 followup/重复
  reconcile 不重复唤醒；retry host 14：官方成功不 followup、官方抛错→followup、无服务→
  followup、两者都失败→错误）。
- **真实 UI 沙箱（真实 Chrome + 真实 `deepseek-flash`）**：
  - 开关：关 → 只有镜像图标、无文字、无 Toast；点一下 → `paused` 显示 **`9m57s`**
    （≤1 小时「分钟秒」格式）、无 Toast；再点 → 关；再点 → 开；右上角原按钮全程保留；
  - 新建会话的梁谷归属：开着开关、高峰发消息 → 会话排队（`paused 梁谷 暂停 9m45s`、无回复）；
  - **重启恢复（空白会话首条排队消息）**：关掉沙箱服务器（模拟关闭应用）→ 高峰结束后重启
    → 1.2s 延迟复查确认仍空闲 → 注入唤醒；日志：`02:18:27.236Z` 注入空 retry 消息、
    `02:18:27.238Z turn/start`，原排队消息被 claim（`02:18:27.335Z user/message`），
    `02:18:32.9Z` 回复 **RESUME2-OK**；
  - **真实数据取证（已有历史的会话）**：重启后官方自己续跑排队消息（`turn/start` 早于任何
    控制器动作），1.12.5 首版在这里多注入了一次、产生空的 turn 2；随后改为「延迟复查」后
    只在「仍旧空闲」时注入，避免重复。
  - 如实说明：走 followup 兜底时，历史里会多一条紧凑的空 retry 消息（「已请求继续生成」），
    可能对应一次空转 turn；消息不会丢。已有历史且官方自己续跑的场景不会触发兜底。
- 中断重试的「官方优先」由单测覆盖（真实 UI 沙箱未构造「用户中断 + 官方 continuation
  恰好可用」的场景）。
- 界面文案门禁 ✓、工具名门禁 ✓。

## 1.12.4 — 2026-11-25

### 按钮图标与右上角一致（镜像）+ 创建成功先给可见反馈

用户截图指出：新建按钮的图标和页面右上角那个方形按钮**不一样**。核对官方实现：
`ui-sidebar-right/shell/ExpandButton.module.css` 里 `IconPanelLeftOutlineRegular` 带
`transform: scaleX(-1)`（“the left sidebar's collapse icon mirrored”，分隔线在右），
而我们的按钮用的是未镜像的原图标（分隔线在左）。

- 图标改为同样的 `scaleX(-1)` 镜像（内联 SVG 兜底也一起镜像），与右上角按钮一致；
- 创建成功后先弹一条「已创建梁谷会话，正在打开…」Toast（600ms）再导航。原因是新会话是
  **空白会话**，页面外观和原新建页几乎一样，没有提示时容易被误判成“按钮没反应”；
- 单测新增图标镜像断言与成功提示断言；302/302。

## 1.12.3 — 2026-11-25

### 修正 1.12.2 的归因与验证记录；客户端导航改为多间隔重试

1.12.2 的发布说明把桌面现象归因成「创建成未挂工作区的孤儿会话」。事后按真实数据结构
（`workspace.json` 的 `tables.workspaces`，而不是误读的顶层 `records`）重新核对：
**7 个点击创建的会话其实都挂在 `dsh-plugins` 工作区里，且全部是空白会话**——创建与归属
一直成功，缺的是**客户端导航**（新会话还没进入客户端列表就 `openSession`，异常被兜底吞掉；
空白会话页面又和原页面视觉相同，用户才连续点击）。1.12.2 的代码修复方向不变（客户端
refresh/重试 + Host 冷会话兜底），本版只做两件事：

- **修正文档归因**：CHANGELOG 1.12.2 与 README 验证行改为「导航竞态为主因、Host 冷会话
  隐患为次因」，并如实记录 7 个会话已挂工作区、均为空白；
- **客户端导航加固**：refresh 之后按 `150/400/900ms` 再重试几次 `openSession`（对同一目标
  幂等），进一步降低列表晚到导致不跳转的概率（1.12.2 只在没有 refresh 接口时重试一次）。

纯文档纠正 + 小加固，单测仍 **302/302**。

## 1.12.2 — 2026-11-25

### 修复：「新建梁谷会话」按钮在真实桌面环境点了没反应（导航竞态 + 冷会话兜底）

**现象**：桌面 profile 里点按钮看起来完全没反应。核对真实数据：每次点击其实都**成功创建了
一个空白会话，并正确挂到了当时的工作区**（`workspace.json` 的 `dsh-plugins` 分组里能看到），
但界面**没有跳转到新会话**；而且新空白会话页面和旧页面长得一模一样，于是用户连续点了 7 次
（`offpeak.json` 里 7 个 `enabled:true` 会话、时间集中在 9 秒内）。

**根因（两个层面）**：

1. **主因（客户端导航竞态）**：RPC 返回新会话 id 后立刻调用 `uiWorkspace.openSession(newId)`，
   而新会话可能还没进入客户端会话列表（Host 的列表刷新事件未到）。`openSession` 失败被兜底
   `catch` 吞掉，界面留在原来的空白页——看起来就是“按钮没用”。
2. **次因（Host 冷会话隐患）**：旧实现只从 live Agent 的 header 取 cwd/工作区；如果源会话是
   还没有 live Agent 的空白会话（某些入口会这样），就会退化成“不带 workspaceId 建会话”，
   新会话将**不挂任何工作区**，即使客户端刷新列表也导航不到。本次桌面实测源会话有 live
   Agent，所以没有触发，但这类环境必须防住。

**修复**：

1. **客户端（主修复）**（`client.js`）：创建成功后先 `ctx.sessions.refresh()`（存在时）再
   `uiWorkspace.openSession(newId)`；没有 refresh 接口时补一次 300ms 延迟重试，消除
   “新会话还没进客户端列表就导航”的竞态；
2. **Host 冷会话兜底**（新模块 `lib/offpeak/create.mjs`，从 `offpeak/index.js` 抽出可单测）：
   源会话头 live Agent 优先，其次从持久化读
   `sessionQuery.traceSession(sourceSessionId).target.header`——冷会话/空白会话同样能拿到
   `cwd` 与 `agentPreset`；
3. **工作区归属**：优先按「源会话是否为该工作区成员」（`workspace.sessionIds`）判断，其次按
   cwd 调 `workspaceRegistry.resolveByPath`；找到就带 `workspaceId` 创建，Host 会把新会话
   attach 进工作区；万一走了 cwd 分支再显式 `workspace.attachSession()` 兜底。

**验证**：

- 单测 **302/302**（新增 `test/offpeak-create.test.mjs` 7 例：冷会话经持久化 header
  取 cwd + 成员关系带 workspaceId、resolveByPath 分支、无工作区回退 cwd、live/header
  preset 两条路径、显式 attach 兜底、UNAVAILABLE/CREATE_FAILED/无 id 失败且不写开关）。
- **真实 UI 沙箱复现+验证**（同时装 `dsh-ungrouped` 让页面显示「未分组」，与桌面环境一致）：
  重启后点按钮 → 行从旧空白会话切到新的 `session-c888e7a6…`；`workspace.json` 的
  「未分组」`sessionIds` 里出现该 id；`offpeak.json` 写入 `enabled:true`；在新会话里发
  「按钮验证：只回复 FIX-OK」→ 日志确认该消息与 assistant 回复都落在 `session-c888e7a6…`
  （旧空白会话保持 0 条消息）——创建、归属、导航三件事都成立。
- `node --check` 全部改动文件；界面文案门禁 ✓、工具名门禁 ✓。

> 旧版本点按钮留下的 7 个空白会话没有删除（属于用户数据，都是空会话，且已挂在
> `dsh-plugins` 工作区里），可在侧边栏里自行删除。

## 1.12.1 — 2026-11-25

### 新能力：「新建梁谷会话」按钮；高峰倒计时改成小时-分钟 / 分钟-秒；子代理覆盖补全

> 本版基于 1.12.0（新增「侧边提问」组件）之上，只改梁谷组件。

**新增按钮**：新建会话页（「未分组 / 标准模式」那一行）在**预设下拉框右侧**新增一个方形图标
按钮，图标复用页面右上角那个方形按钮（`IconPanelLeftOutlineRegular`，右上角原按钮保留）。
点击 = 创建一个新的**梁谷会话**：Host 在源会话所在工作区新建空白会话并把该会话的梁谷开关
写为启用，然后浏览器打开新会话；高峰时段会立刻按暂停处理，空闲时段则正常。

- 客户端注册在真实 slot `conversation.hero.options`（list / session scope），并用注入的
  `:has()` 样式把该行的 `heroOptions` 容器从行尾拉回预设右侧；按钮带 `data-dsh-lianggu-new`。
- Host 新增 RPC 端点 `createLiangguSession`（payload `{sessionId}`）：`sessionController.create`
  同一工作区建空白会话（`workspaceRegistry.resolveByPath` 解析工作区、`agentPresets.presetForSession`
  沿用 preset），成功后 `controller.setEnabled(newId, true)`；失败返回 `UNAVAILABLE` /
  `CREATE_FAILED`，界面用 Toast 报错。
- 没有 `sessionController` 的部署里该端点返回 `UNAVAILABLE`（status/setEnabled/diag 不受影响）。

**倒计时格式**（用户要求）：高峰暂停时 chip 上的剩余时间——
- 剩余 **> 1 小时**：`3h05m`（小时 + 两位分钟）；
- 剩余 **≤ 1 小时**：`12m34s`（分钟 + 两位秒；不足 1 分钟显示 `0m42s`）。

**子代理覆盖补全（用户要求「整个会话，含它的子智能体们」）**：`coveredOf` 改为**先检查祖先
会话的启用记录，再看它有没有 live Agent**——父会话已关闭（没有 live Agent）但开关仍写着启用时，
它的子代理也必须被梁谷覆盖；父会话既不在线也没记录时仍不覆盖。新增单测覆盖这两种情况。

**验证**：

- 单测 **296/296**：新增 `formatOffpeakCountdown` 边界（>1h=`3h05m`、59m59s、1h整点=`60m00s`、
  不足1分钟=`0m42s`、非法/负数=`0m00s`）、`LiangguNewSessionButton` 渲染（data 钩子/标题/busy
  禁用/能力停用与无 session 隐藏占位/失败 Toast）、点击流（busy 同步、RPC method+payload、
  成功后 `uiWorkspace.openSession(新id)`、失败码与无连接文案、不误开新会话）、hero slot 注册
  （`conversation.hero.options` / id / order / locale）与词典键集；Host 侧新增
  「父会话离线但启用 → 子代理仍被 hold/cancel」「父会话离线且无记录 → 不 hold」以及
  `createLiangguSession` 端点 6 例。
- **真实 UI 沙箱（真实 Chrome + 真实 `deepseek-flash`，1.12.1）**：
  - 新建会话页「标准模式」右侧出现方形按钮（实测预设 rect `546–652`、按钮 `654–682`，间距
    **2px**），图标与右上角「打开右侧边栏」按钮同款，**右上角原按钮保留**；
  - 点击 → Host 创建新会话 `session-30b463a5…`，`offpeak.json` 写入
    `{"enabled":true}`；新会话第一条消息后 chip=`paused`、文本 **「梁谷 暂停 1h17m」**
    （>1 小时 → 小时+分钟），title 含高峰时段、「将在 21:33 自动恢复」「队列中 1 条消息」；
  - 新会话日志只有一条 `agent/inbox/spliced`（20:15:10.097Z），**无 `turn/start`、无
    `assistant/message`**（按钮建出来的会话确实处于暂停）；
  - 按钮失败/无连接路径由离线单测覆盖（沙箱未构造失败注入）。
- ≤1 小时倒计时格式（`12m34s` / `0m42s` / `60m00s`）由单测钉死；真实沙箱只跑了 >1h 分支
  （时间窗覆盖不足 1 小时的场景没另配一套沙箱）。
- 界面文案门禁 ✓、工具名门禁 ✓。

## 1.12.0 — 2026-11-25

### 新组件「侧边提问」（`dsh-session-enhance/sideask`）

从独立插件 `dsh-side-ask` 合并进来的第五个组件，并按需求重做了问答模型：

- **不再 fork 原会话**：侧边会话用 `sessionController.create` 新开一个普通会话（沿用原会话的
  工作区与 Agent 预设），把原会话 id 写进**询问提示词**，让模型用 `session_overview` /
  `session_grep` / `session_read` / `session_lookup` 按 id 查询需要的内容。侧边会话不背原会话的
  上下文预算，也不继承思考/工具轨迹。
- **只读**：创建后立即切到 `read-only` 权限预设；**fail-closed**——只读切不上就归档刚建的会话
  并报错。模型请求提权时走审批，默认拒绝。
- **保留 = 普通会话**：点「保留」恢复原会话当时的权限预设（可写），关闭标签也不归档；
  「改回临时」再切回只读。
- **三个入口**：右侧栏引导页（guide）卡片、标题栏按钮、选中文字的合并弹层（「引用文本」+
  「侧边提问」并排；接管官方 `quote` 表面，组件停用时自动撤销并恢复官方表面）。
- Host 半提供 RPC `/dsh-session-enhance-sideask`（probe / create / setPreset / restore / forget），
  浏览器半先渲染再探测，行停用即撤下全部界面。
- 新增 `sideask/` 组件行、`lib/sideask/`（prompt / rpc / host）与测试：`test/sideask.test.mjs`
  （提示词、RPC 信封、创建/只读 fail-closed/恢复）、`test/sideask-client.test.mjs`（注册形状、
  探测撤下、记录表、引用格式化）；`test/entries.test.mjs` 增加第五个入口断言。
- 独立插件 `dsh-side-ask` 已并入本包：本地目录与 profile 行移除，GitHub 仓库归档。

## 1.11.1 — 2026-11-25

### 破坏性修正：第四个组件更名「梁谷」，并按 DeepSeek 官方「空闲时段」口径重做时间判定

**用户纠正的两点**：

1. 组件名是 **「梁谷」**（1.11.0 里叫「谷峰会话」是错的）。
2. 我之前把「谷时」实现成每天 00:30–08:30 的单窗口，**这是错的**。官方文档《模型 & 价格》
   对空闲/高峰的定义是：

   > 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）
   > 9:00 - 12:00、14:00 - 18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天
   > 均为空闲时段。

   也就是说：**高峰 = 工作日两个上午/下午时段；午休、夜间、周末、法定节假日全天都是空闲。**

**改动（破坏性：Config 字段与 status 字段都变了）**：

- `lib/offpeak/window.mjs` 重写为「高峰时段」模型：
  - `DEFAULT_PEAK_WINDOWS = '09:00-12:00,14:00-18:00'`；`timeZone` 默认 `Asia/Shanghai`；
  - 判定顺序固定为 **周末 → 法定节假日 → 高峰窗口**：周末全天空闲（即使官方把某个周六
    调成上班日，DeepSeek 口径仍按「周一至周五」）；工作日落在节假日表里也全天空闲；
    其余工作日命中任一高峰窗口才算高峰；
  - `nextBoundary()` 遍历未来日历日的**高峰日窗口起点/终点**取最近一次切换：窗口起点
    → `pause`，窗口终点 → `resume`；于是周五 18:00 之后的下一次暂停是**下周一 09:00**，
    连续节假日会自动跳过去；
  - 内置 **2026 年中国法定节假日**（国务院办公厅 2026 年放假通知：元旦 01-01..01-03、
    春节 02-15..02-23、清明 04-04..04-06、劳动 05-01..05-05、端午 06-19..06-21、
    中秋 09-25..09-27、国庆 10-01..10-07）。周末本来就空闲，列全日期只为便于人工核对；
    跨年后需要更新节假日表（或把 `holidays` 配置成空串表示不享受节假日豁免）。
  - 非法 `peakWindows` / `timeZone` / `holidays` 逐项回退默认并记 `issues`，只在启动时 warn 一次。
- Config 四个 volatile 字段改为：`peakWindows`（默认 `'09:00-12:00,14:00-18:00'`；
  逗号分隔的 `HH:MM-HH:MM`，起点含终点不含）、`timeZone`（默认 `Asia/Shanghai`）、
  `holidays`（默认 2026 日期串；空串=不豁免节假日）、`defaultEnabled`（默认 false）。
  **旧的 `offPeakStart` / `offPeakEnd` 已删除**，profile 补丁层里如果写过会不再生效。
- `status` 契约改为：`{ enabled, enabledSource, paused, idle, schedule:{ peakWindows,
  timeZone, holidaysCount }, serverNow, nextChangeAt, nextChangeKind, cover, persisted,
  build }`；删掉 `window` 与 `offPeak`。`diag.paused` 仍是全局「当前是否高峰」。
- 浏览器半（`client.js`）：所有用户可见文案改为「梁谷 / 空闲时段 / 高峰时段」；chip 四态
  `off` / `paused` / `idle` / `busy`；title 里展示「高峰时段：周一至周五 09:00–12:00、
  14:00–18:00（Asia/Shanghai，法定节假日与周末除外）」与下一次自动切换时间。原有 15 秒
  轮询 / 1 秒倒计时 / 能力探测 405 隐藏 / 失败 Toast 机制不变。
- 组件 locale（`offpeak/locale/{zh,en}.json`）标题改为「梁谷」，描述按官方口径重写。

**行为不变的部分**：峰时「把 Agent 用 maintenance hold 钉住 + running 同步 cancel 兜底」、
排队输入进入 durable inbox、空闲开始自动释放续跑、回合中途被暂停后补 continuation 空消息、
子代理沿祖先链一起覆盖、每会话开关持久化 `offpeak.json`、组件可单独启停——这些都是
1.11.0 已验证过的机制，本次只换时间口径与命名。

**验证**：

- 单测 **268/268**（`offpeak-window` 15 例重写：工作日 09:00–12:00/14:00–18:00 两段峰时与
  边界、午休/夜间空闲、周末全天空闲、2026 节假日工作日空闲（01-01 周四、02-23 周一）、
  节后恢复、周五 18:00 后下一次 pause=下周一 09:00、连续节假日自动跳过、跨时区 DST、
  非法 `peakWindows`/`holidays`/时区回退；controller/rpc/entries/client 同步新契约）。
- 独立离线复核（verifier，不依赖实现的自写断言）：**64/64 PASS**——固定时间戳的
  `isPeakAt` 表（工作日 10:00 峰、12:30/13:59 空闲、14:00 峰、17:59 峰、18:00 空闲、
  周六/周日全天空闲、2026-01-01 周四空闲、2026-02-23 周一空闲、2026-02-24 周二峰）、
  `DEFAULT_HOLIDAYS` 与国务院 2026 通知逐段核对（33 天）、`nextBoundary`
  （11-25 12:30→当日 14:00、11-27 周五 18:30→11-30 周一 09:00）。
- 真实 Loader 冒烟（headless 沙箱）：compose 输出 **4 行**（含 `dsh-session-enhance-offpeak`），
  任务 exit 0、stderr 空。
- **真实 UI 沙箱（lead，真实 Chrome + 真实 deepseek-flash）**：profile patch 把
  `peakWindows` 设为 `09:00-18:22`（当时 18:19 处于高峰、边界 18:22）：
  - 默认 chip 文本「梁谷」、title 含「高峰时段：周一至周五 09:00–18:22（Asia/Shanghai，
    法定节假日与周末除外）」；
  - 18:19:02 点开关 → `paused`、文本「梁谷 暂停 2m51s」、title「将在 18:22 自动恢复」
    「队列中 1 条消息」；18:19:04 发「梁谷验证：只回复 LIANGGU-QUEUED-OK」→ **无回复**；
  - 会话日志：seq20 `agent/inbox/spliced` time=`2026-11-25T10:19:04.159Z`，之后
    **2m56s 内只有这一条 inbox splice，零 `turn/start`、零 `assistant/message`**；
    seq21 `turn/start` time=`2026-11-25T10:22:00.012Z`（**边界 18:22:00 后 12ms**）→
    seq25 `assistant/message` 10:22:05.442Z；chip 变 `idle`「梁谷 空闲」、队列清空、
    title「将在 09:00 自动暂停」（下一次高峰为次日 09:00，与配置一致）。
  - 独立 verifier 另验：插件页「包含的组件 共 4 个 · 4 运行中」第 4 行为中文「梁谷」。
- 界面文案门禁 ✓（包根卡片 + 组件 locale 中文「梁谷」）、工具名门禁 ✓。

> 1.11.0 的条目保留在下面作为历史记录；那一版的时间窗实现（00:30–08:30）**不要使用**，
> 1.11.1 才是按官方口径的实现。

## 1.11.0 — 2026-11-25

> **此版本已被 1.11.1 取代**：组件名「谷峰会话」改为「梁谷」，且这里的空闲时段实现
> （每天 00:30–08:30 单窗口）**不符合官方口径**，不要使用；详见上方 1.11.1。以下为当时记录。

### 新能力：第四个组件「谷峰会话」——峰时暂停、谷时自动恢复

**它是什么**：会话标题栏右上角新增「谷峰」开关。打开后，在 DeepSeek 峰时（默认 = 谷时窗口
00:30–08:30 以外的所有时间）暂停该会话的模型调用：用户发出的提示留在**官方 durable 队列**
（composer 上方的 Queue dock），不会开始任何模型请求；谷时一到自动释放队列并按顺序续跑。
峰时开始的那一刻正在跑的回合会被中断（保留队列），谷时自动补一条官方 continuation 形状的空
消息（聊天里显示「已请求继续生成」）续跑。窗口 / 时区 / 新会话默认启用都可在设置页改；
子代理会话（沿 `session.header.parentSession` 的祖先链）一并覆盖。

**为什么这样做（机制取舍）**：第一直觉是用 `agent/pre-step` 返回 `{kind:'reject'}` 拦住模型
调用。但按运行时文档与源码，被 reject 的那一步里 `inbox.claim()` 取走的提示**既不会落
`user/message`、也不会退回 inbox**——用户消息会凭空消失，历史里只留一个 blocked 空轮。
最终采用三层：

1. **hold（主）**：对 idle Agent 调 `runMaintenance()` 挂起维护相位。`agent.status` 仍是
   `idle`（UI 不显示"运行中"），此间 `agent.followup()` 的消息写进 durable inbox 并置维护相位的
   `wakeRequested`；维护期一结束，运行时**自动唤醒**排队的输入——这就是"谷时自动恢复"。
2. **安全网（次）**：`agent/status: running` 的监听里同步
   `agent.cancel({ kind:'hook', reason:'offpeak-pause' }, { keepInbox: true })`。这发生在
   `wakeDriver` 同步派发状态、`kick()` 还没 append `turn/start` 的窗口里，所以拐点上的回合
   被 abort 在模型调用之前、消息仍留在 inbox（实测会话日志：无 `turn/start`、无 `assistant/*`，
   只有 inbox splice）。
3. **补齐**：`agent/created` 本身在创建流程自己的 `runMaintenance` 里派发，此时再
   `runMaintenance` 会抛 `"already has active work"`；所以创建后只排一次延后 reconcile，由
   `agent/status: idle` 与 1 秒 reconcile 兜底 arm。

**新增**：

- Loader 行 `dsh-session-enhance-offpeak`（`offpeak/index.js`，组件标题「谷峰会话」）；
- `lib/offpeak/window.mjs`：HH:MM / IANA 时区 / 跨午夜窗口 / 下一次边界，纯函数；非法配置逐字段
  回退默认并只 warn 一次；
- `lib/offpeak/store.mjs`：`<DSH_HOME>/dsh-session-enhance/offpeak.json` 每会话开关（原子写、
  容量 500 按 updatedAt 淘汰、损坏时备份成 `.corrupt-<ts>.bak` 后从空表继续、写盘失败只让 RPC
  返回 `persisted:false` 而不阻止开关生效）；
- `lib/offpeak/controller.mjs`：`coveredOf`（本会话或任一 live 祖先会话启用即覆盖）、
  hold / cancel / reconcile、1 秒 tick（只在峰时且有覆盖会话时开）、边界精确 `setTimeout`
  （只在边界变化时重建）、释放后按「队列有消息但没 wakeRequested」或「interrupted」补续跑消息；
- `lib/offpeak/rpc.mjs`：`/dsh-session-enhance-offpeak`（status / setEnabled / diag；admit 认证 +
  prefix 路由，沿用分享 / 中断重试已验证的配方）；
- 浏览器半：标题栏 `conversation.session.header.utilities` 槽位 order `-12` 的「谷峰」chip
  （off / paused+倒计时 / active / busy 四态、失败 Toast、15 秒轮询 + 1 秒倒计时、能力探测
  405 时换隐藏占位）；en/zh 各 18 个 `offpeak.*` 词条；`data-dsh-offpeak-button` /
  `data-offpeak-state` / `data-offpeak-enabled` 测试钩子；
- Config 四个 volatile 字段：`offPeakStart`（默认 00:30）、`offPeakEnd`（默认 08:30）、
  `timeZone`（默认 Asia/Shanghai）、`defaultEnabled`（默认 false）；
- `package.json` 的 exports/files/keywords、`cordis.patch.yml` 第四行、
  `offpeak/locale/{en,zh}.json`。

**行为与边界**：

- `status.paused = enabled && 峰时`（本会话），`diag.paused` = 全局峰时；
- 开关即时生效：峰时打开立即暂停（必要时中断当前轮）；关闭立即释放，队列里的消息马上开始跑；
- 子代理覆盖：沿 live 祖先链判断，禁用父会话时子树 hold 一并释放；
- 不经过 Agent 的辅助模型调用（例如手动「翻译推理」这类直接调 `llm` 的按钮）不在暂停范围内；
  被中断轮次里**已经执行完**的工具调用不会回退；
- 没有 `agents` 服务的部署（headless 等）里组件干净激活但无事可做；Host 重启后开关偏好仍在
  （`offpeak.json`），hold / interrupted 是进程内状态、重启后按「峰时该暂停」重新推导；
- 停用 `dsh-session-enhance-offpeak` 行 → RPC 落 SPA fallback（405）→ chip 换成隐藏占位，
  该会话立即不再暂停。

**验证**：

- 离线：单测 **262/262**（新增 `offpeak-window/-store/-controller/-rpc` 与 `offpeak-client`
  用例：窗口边界/跨午夜/非法配置、原子写/容量/损坏容忍、创建窗口 arm、首个 prompt 在 arm 前被
  cancel、running→cancel keepInbox、队列消息不被误 cancel、释放续跑、子代理覆盖正/负、
  禁用/dispose、RPC 端点与入参校验、浏览器半注册/词典/状态机/轮询清理）；`node --check` 全部
  改动文件；
- 真实 Loader 合成（headless 沙箱）：`devkit_sandbox_compose` 输出 **4 行**（含
  `id: dsh-session-enhance-offpeak` / `name: dsh-session-enhance/offpeak`），headless 跑任务
  exit 0、stderr 空（无 `did not activate`）；
- **真实 UI 沙箱端到端（主链路，lead 复核）**：web 沙箱、真实 Chrome、真实 `deepseek-flash`；
  profile patch 把谷时窗口设为 15:53 开始，15:41 点开关（`paused` + 倒计时 11m24s）并发
  「只回复 VALLEY-QUEUED-OK」：
  - 会话日志 seq34 `agent/inbox/spliced` time=`1795592505.47`（15:41:45.47）之后 **8m48s 内
    只有这一条 inbox splice，没有任何 `turn/start` / `user/message` / `assistant/message`**
    ——暂停期 0 次模型调用；
  - seq35 `turn/start` time=`1795593180.02`（**15:53:00.02，窗口起点后 20ms**）→ seq42
    `assistant/message` 15:53:06.66；UI 回复 `VALLEY-QUEUED-OK`、chip 变 `active`、队列清空；
  - 暂停中刷新页面：chip 仍 `paused`、队列条仍显示那条消息（状态来自 Host，不是前端内存）；
  - 关开关后发「只回复 DIRECT-OK」→ 立即进入「深度求索中」并 25 秒完成（对照组成立）。
- **独立验证（verifier，另一沙箱 + 另一模型会话）**：A–F 全绿，另加「回合运行中切暂停」e2e：
  seq39 `turn/start` 15:51:58.698 → 点暂停 → seq47 `turn/end`
  `reason:{kind:"aborted",reason:{kind:"hook",reason:"offpeak-pause"}}` 15:51:59.756（该轮
  **无** `assistant/message`）→ seq49 `turn/start` 15:54:00.002（窗口起点后 2ms）→ seq54
  `assistant/message` 15:54:17.017；UI 依次显示「已停止」「已请求继续生成」「已完成」。
  同一验证里确认：暂停期 15:27:11.773（inbox splice）→ 15:36:00.008（`turn/start`）之间
  **零** `turn/start` / `assistant/message`；`offpeak.json` 落盘为
  `{"version":1,"sessions":{"<id>":{"enabled":true,...}}}`；插件页「包含的组件 **共 4 个 ·
  4 运行中**」第 4 行是中文「谷峰会话」（不是包名/子路径）；停用该行后 chip 换成
  `data-offpeak-hidden="disabled"`、`POST /dsh-session-enhance-offpeak/status` 返回 **405**，
  重新启用后 chip 恢复；
- 界面文案门禁：`check-plugin-locale.mjs` ✓（卡片标题/描述中文化）；工具名门禁：
  `check-tool-names.mjs` ✓（本组件不注册工具）。

## 1.10.6 — 2026-11-25

### 文档：README 补「加载方式」标记（devkit 约定 §10.0）

纯文档改动，无行为变化：按约定 §10.0 判定本包为 **常驻（UI + 诊断）**，并在 README 顶部写明。
标记行原文：

```text
加载方式：常驻（理由：UI 类 + 诊断类——3 个界面组件常驻，5 个 `session_*` 诊断工具要求任意模式随时可用；约 6.5k 字符 schema 是"常驻里最贵但确实要随时可用"的一类）
```


## 1.10.5 — 2026-11-20

### 记录 1.10.4 的终局验证方法：用 asar 里的**官方投影定义**跑双向对照

1.10.4 的门禁 4 是 `Session.fromRestore`，而它**不校验** `turn/end.reason`——挡病因 B 的是门禁 3。
为了证明「修完之后用户真的能打开历史」，1.10.4 交付时又做了一次**投影层**验证，方法留档：

1. 从 `app.asar` 抽出三个文件/包（`app.asar` 头部 12B 处读 header JSON 长度，文件内容在
   `8 + headerSectionSize + offset`；本次 592 个 zod 文件 + `@deepseek-ai/dsh-brand` +
   `@deepseek-ai/dsh-api-session-controller/src/continuation.ts`）。
2. 把 `zod` 与 `dsh-brand` 放到 `node_modules/`，`continuation.ts` 直接 `import`——Node ≥22.18
   默认剥离类型，`import type` 会被擦除，只需要 `brandNumber` 与 `z` 两个真实运行时依赖。
3. 对整份日志逐事件 `def.apply(state, event)`，最后取 `def.wire.view(state)`。

**结果（双向对照）**：

- 修复后（含修复后新追加的事件，1732 条）：`ok: true`，`view: null`（可继续，无失败回合）。
- 修复前的 `.bak-` 备份：**一字不差复现用户看到的错误**——
  `TypeError: Cannot read properties of null (reading 'kind')` at `continuation.ts:46:42`。

> ⚠️ 这条没有内置进脚本：它依赖 asar 内部路径（`src/continuation.ts`、`@deepseek-ai/dsh-brand`），
> 跨 DSH 版本可能变。**门禁是否内置，判断标准是「路径变了会不会静默放过」**——会，所以先留手工步骤；
> 将来若要内置，必须「抽不到就明确报错/要求 --allow-missing-projection」，不能静默跳过。

## 1.10.4 — 2026-11-20

### `repair-session-log.mjs` 新增病因 B：修 `turn/end.reason === null`（DSH 投影层崩溃）+ 并发写保护

**背景**：用户报「历史加载失败：failed to project session `session-01916ad6` … Cannot read
properties of null (reading 'kind')（gateway/internal）」。`session_lookup` / `readSession` 都正常，
只有 GUI 打不开历史——说明坏在**投影层**而不是重放校验。

**病因**（运行时源码 + 日志双向确证）：`dsh-commander-mode` ≤ 7.25.0 的退化看门狗调用
`agent.cancel({ kind: 'degeneration' }, { keepInbox: true })`，而 `AgentCancelCause` 是**封闭 union**
（`user | parent | hook | disposed`）。`agent-loop/src/agent.ts:94-109` 的 `abortedCancelCause()`
用 exhaustive switch 归一化，未知成员走 `assertNever()` 抛错；异常发生在 `finally` 之前，
`turnEnds` 仍是 `null`，`finally`（同文件 428 行）照样
`append('turn/end', { turn, reason: turnEnds! })` → 持久化出
`{"type":"turn/end","data":{"turn":N,"reason":null}}`。

这条事件能过 `Session.fromRestore`（只校验信封 / seq / surface / header），但投影层必崩：
`api/session-controller/src/continuation.ts:46` 读 `event.data.reason.kind` → TypeError
（`history/controller.ts:172` 用 `projectionMode: 'all'` 调 `observeSession`）。服务端另有
`subagent/src/projection.ts:93` 与 `lifecycle.ts:83`、`core/agent/src/consumed-work.ts:43` 读同一
字段，客户端十余处也是同样写法。

**改动**：

- `scripts/repair-session-log.mjs`：
  - 新增「病因 B」识别与修复：`turn/end.data.reason` 为 `null` / 缺失 / 非对象时，改写为合法值。
    默认 `{"kind":"aborted","reason":{"kind":"legacy"}}`（DSH 给「原始记录没带 cause 的导入」
    准备的成员；客户端只显示「已停止」，不会伪造「进程已退出」）；新增 `--cause <JSON>` 可写入
    已知确切原因。
  - 新增**门禁 3**：`turn/end.reason` 结构不变量（对象 + `kind` ∈ `TurnEndReasonMap` 已知成员 +
    `aborted.cause.kind` ∈ `user|parent|hook|disposed|legacy` + `error` 必须有 `error.code`）。
    这道门禁是专门挡病因 B 的——`fromRestore` **不校验**该字段。
  - 新增**并发写保护**：读入后若文件 `size/mtime` 变化（会话仍活着、正在 append）就拒绝写回，
    避免覆盖并发追加的事件。
  - 主流程改为两类病因可并存：没有可修项才退出；有病因 A 时仍按原逻辑删事件 + 重编号 + 重映射。
- `README.md`：该节改写为两类病因、五道门禁、`--cause` 用法与并发写保护。

**验证**：

- 单测 `node --test` 全绿。
- 真实数据：全库 **798 份**会话日志扫描出 **17 个** `turn/end.reason === null` 的会话
  （跨 3 个工作区；15 个紧跟在「退化输出看门狗」通知之后，2 个是 0.8.x Worker Session 时代
  的旧代码）。17 份全部：dry-run 五道门禁通过 → `--apply` 写回（各自 `.bak-<时间戳>` 备份）→
  复核「已无可修项」；再全库重扫 **0 个残留**。
- 目标会话 `session-01916ad6`：1708 事件、`fromRestore` 通过（surface 576 节点）、
  重打包回读一致。

## 1.10.3 — 2026-11-19

### 适配 DSH 0.2.2-rc.5：删除路由上的 master-only `auth` 键，准入由 handler 内 `connection.admit` 保证

**背景**：上一轮适配按 master 基线（checkout `39163dd30f`）写了「DSH 0.2.2-rc.3 起
`webServer.register()` 路由默认 `auth: 'required'`、未登录请求会在进入 handler 前被拒（503），
所以分享页必须显式 `auth: 'anonymous'`」。该机制**只存在于 master**：rc.5 的 `WebRoute`
只有 `kind` / `path` / `handler`（`packages/host/webserver/src/index.ts:52`），`register()`
只做 `table.set(path, route)`（同文件 :445），没有路由级认证，也没有 `webserver/authorize`
事件或 503。

**改动**：

- `lib/public.mjs`：删除分享页路由对象上的 `auth: 'anonymous'`；注释改写为 rc.5 事实
  （rc.5 无路由级 auth 字段，本路由的准入边界是 URL 里的随机 token；旧版 `auth` 键在 rc.5
  被静默忽略，本次删除以免误导）。
- `test/routes.test.mjs`：重写为「四条路由注册对象都无 `auth` 字段」+「分享页 handler 行为
  （未知 token 404 / 非 GET·HEAD 405 / 合法 token 200）」+「三条 RPC 路由仍以
  `connection.admit` 为准入（拒绝 401/403 不进业务、放行才进业务）」。
- `README.md`：分享路由一节改写为 rc.5 事实（路由级 `auth` 只在 master 存在，rc.5 没有
  该字段；三条 RPC 的唯一准入是 handler 内 `connection.admit`）。
- **保留**三处 handler 内的 `connection.admit(req)`：rc.5 上它是 RPC 通道的**唯一**准入，
  且 `PeerAdmission` 只有 `{ peer }` / `{ rejection: 401 | 403 }`（没有 503）。
- 并删除 `subagents.listChildren` / `agentTeams.listMembers` 两处旧版死 fallback：
  `lib/subagent/host.mjs` 的 `listDirectChildren` 不再探测 `listChildren`（rc.5 只有
  `listDescendants`，没有该 API 时返回 `[]`）、`childIdentityOf` 不再探测 `listMembers`
  （rc.5 的 Team 只剩任务板），`diag` 的 `subagentListing` 也不再报 `listChildren`。

**验证**：

- 单测 `node --test`：**189/189** 通过（`test/routes.test.mjs` 由 3 例重写为 4 例；
  `test/subagent.test.mjs` 的夹具与两处用例按 rc.5 语义改写，数量不变）。
- 断言有效性做过变异验证：把 `auth` 键加回、把分享 RPC 的 `admit` 绕开、把
  `listChildren` fallback 加回，三处改动分别让对应用例失败（不是恒真断言）。
- `node --check` 改动文件全过。
- 依据：`git -C E:\deepseek-harness show dsh-v0.2.2-rc.5:packages/host/webserver/src/index.ts`
  → `export interface WebRoute { kind; path; handler }`（第 52 行）、
  `register(route: WebRoute | WebResourceRoute)` 仅 `table.set`（第 445 行），全文件无
  `503` / `authorize`；`packages/client/connection/src/rpc.ts:119` →
  `PeerAdmission = { peer } | { rejection: 401 | 403 }`；`subagents` / `agentTeams`
  服务方法表在 rc.5 没有 `listChildren` / `listMembers`。

## 1.10.2 — 2026-11-17

### 修复：工具名 `session_search` 与随附包撞名，导致官方「会话搜索」插件整行报异常

**现象**（用户截图）：「设置 → 插件 → 实验性插件 → 会话搜索」页里，「包含的组件」下的
**会话历史工具**（`optional-tool-session-query` / `@deepseek-ai/dsh-tool-session-query`）
显示 **异常**，原因：

```
tool "session_search" is already registered (for a per-agent variant, register
through that agent's `agent.ctx` instead)
```

**是我 1.10.0 引入的回归**：那一版新增的「会话内检索」工具取名 `session_search`，而随附包的
`dsh-tool-session-query` 注册的五个工具里第一个就是 `session_search`（另外四个是
`session_event_search` / `session_event_read` / `session_trace` / `session_event_trace`，
抄自 `app.asar` 的 `dsh-tool-session-query/src/index.ts`）。工具注册表对重名**硬失败**，
于是后注册的那一侧整行激活失败——官方那行被标成「异常」，它的五个工具（含跨会话检索）
全部不可用。

**修法**：

- 本插件的会话内检索改名 **`session_search` → `session_grep`**（语义也更准：字面匹配、
  大小写不敏感、不走 FTS 索引）。`session_lookup` / `session_overview` / `session_read` /
  `session_resume_subagents` / `session_share` 与官方名字不冲突，保持不变。
- 新增门禁测试「工具名不得与随附包的官方工具重名」：把官方那五个名字抄成常量清单
  （注明版本与来源文件），注册出来的每个工具名与之相交就失败——下次再撞名会先在单测里红掉，
  而不是让用户在插件页看到红字。升级 DSH 后需复核该清单。

**验证**：

- 单测 **189/189**（新增重名门禁 1 例；工具名断言改为 `session_grep`）。
- 归因证据：`git show <1.10.1>:lib/tools/search.mjs` 里正是 `name: 'session_search'`；
  全工作区扫描确认**没有其它插件**注册这个名字（其余命中只是测试夹具）。
- devkit headless 沙箱（真实 Loader + 真实注册表）：用一次性探针插件在运行时打印
  `ctx.tools.schemas()` 的全部工具名（`process.stderr` 输出，不依赖模型自述）——
  官方 `@deepseek-ai/dsh-tool-session-query` 行与本插件**同时装载**时，注册表里共有
  **11 个 `session_*` 工具并存**：

  ```
  session_event_read, session_event_search, session_event_trace,   ← 官方
  session_grep, session_lookup, session_overview, session_read,
  session_resume_subagents, session_share,                        ← 本插件
  session_search, session_trace                                   ← 官方
  ```

  修复前官方的 `session_search` 会因重名注册失败（整行异常、五个工具全不可用），
  修复后它与本插件的 `session_grep` 并存。

**用户要做什么**：重启 DSH 后，官方「会话搜索」那一行会恢复「运行中」，跨会话检索
（`session_search` / `session_event_*`）重新可用；本插件的会话内检索改用 `session_grep`。

## 1.10.1 — 2026-11-16

### 修复：「压缩」动作被注入进了错误的用量面板

**现象**（用户截图指出）：「压缩上下文 · 自动压缩：开 ｜ 压缩」这一行同时出现在三个面板里——

- **本轮用量**（composer 上方那枚数据库图标点开，`2,692,918 tok` + 提供方/缓存命中/输出）→ 不该有；
- **Token 用量**（会话统计 pill 点开，`129,393,100 tok`）→ 不该有；
- **上下文已用 45% ~477K / 1M**（官方 ContextMeter，系统提示词/工具定义/对话消息）→ 只该这里显示。

**根因**：面板识别判据太松。旧判据是「`role="dialog"` + 内含 `<dl>` + 文本含 `NN%`」，
而两个用量面板同样是 dialog、同样有 `<dl>`、文本里同样有百分比（缓存命中 99.9% / 94%），
于是被误判成 ContextMeter，动作行被注入了三个面板。**症状不是"多了个按钮"，而是"按钮出现在
语义不对的地方"**——用户一眼就看出来了。

**修法**（`client.js` 的 `isContextPanel` / `findContextPanel`）——三条独立判据同时成立才注入：

1. **排除用量面板**：其 `<dl>` 带官方源码里写死的 `data` 属性——`data-turn-usage-details`
   （`dsh-client-ui-chat/src/client/chat/TurnUsagePanel.tsx`）与
   `data-session-stats-details`（同包 `StatsPills.tsx`）；
2. **ContextMeter 的 breakdown 结构**：`<dl>` 的直接子元素**恰好 3 个 `div` 行**，每行有 `dt`
   且 `dt` 内有色块 `span`（依据 `dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx`；
   用量面板是扁平 `dt/dd`，没有行容器与色块）；
3. **头部「~已用 / 窗口」比值**（如 `~477K / 1M`，与界面语言无关）。

另外 `findContextPanel()` 优先挑带内联 `position-anchor: --dsh-context-…` 的那个（官方用
CSS anchor positioning 定位该面板），浏览器不支持该属性时退回结构判据。

**边界（刻意的失败方向）**：任一条不满足就不注入 → 最坏情况是这一行不出现；手动压缩在
输入框里还有官方 `/compact` 命令入口，不会因此失去能力。**绝不能**再出现在错误的面板里。

**验证**（devkit web/UI 沙箱，真实 Chrome + 真实 client 半）：

- 按两个官方组件的源码结构**还原三种面板 DOM**，放进真实页面，让插件的
  `MutationObserver` 走真实代码路径：
  - 上下文已用面板 → 注入 **1** 行（`压缩上下文 · 自动压缩：关 ｜ 压缩`），样式与官方
    `.row` 同字号/分隔线；
  - 本轮用量面板 → **0** 行；Token 用量面板 → **0** 行；
  - 对照实验：**旧判据**对「本轮用量」夹具返回 `true`（证明夹具能复现原缺陷），新判据返回 0 行；
- 截图目视确认：三个面板并排时，只有最右边「上下文已用 45% ~477K / 1M」底部多出那一行。
- 单测 **188/188** 仍全绿（client.js 无单测，本项由 UI 沙箱覆盖）；`node --check client.js` 通过。

## 1.10.0 — 2026-11-16

### 新能力：会话「先概括、再定向读」三件套（overview / search / read）

**诉求**（用户原话）：「就是拿到会话 id 时可以知道整个会话的概括情况，然后再决定怎么读取，
这些都需要整成工具，并且对应长会话还需要有对应的检索工具。你可以看看
`session-aa989be9` 会话的情况，取会话信息很艰难。」

**先看真实卡点**（不是凭感觉加工具）：把 `aa989be9` 的完整日志解开统计——**4468 个事件、
736 次工具调用、680 条助手消息、2730 分钟跨度**。用 `session_lookup` 读这种会话只能拿到
「最后 10 条、每条截断 800 字符」，既慢又看不出全貌。更硬的限制来自官方工具：在
`session-aa989be9` 的日志里（seq 32）真实出现过

```
Error: session target is outside the caller workspace
SESSION_QUERY_TOOL_UNAUTHORIZED
```

——官方 `session_event_search` / `session_event_read` **按工作区授权**，用户粘来的会话 id
常常属于别的工作区（本次就是 `E:\顺灵 Boardmate`），于是「检索/精读」整条路被挡住。本插件
走 `ctx.get('sessionQuery')` 服务，没有这层工具级限制，所以把检索与精读补在这里。

**三个新工具**（都只读、都跨工作区可用）：

| 工具 | 一次调用读什么 | 回答什么 |
|---|---|---|
| `session_overview` | 目标会话**一次**整份日志（`readSession`）+ 语料库列举 | 这是什么会话、多大（事件数/工具调用/回合/跨度）、被交办什么、最近在做什么、树长什么样、下一步该用哪个工具 |
| `session_search` | 目标会话**一次**日志扫描（`filterEvents`） | 里面提到 X 的地方在哪（seq + 片段 + `nextFromSeq` 翻页） |
| `session_read` | 目标会话**一次**日志读取（`readEvent` 窗口 / `readSurface` 尾部） | 某个 seq 前后到底写了什么（含 log-only / shadowed 事件） |

实现要点（都在 `lib/inspect.mjs`）：

- **统计必须用原始日志，不能用当前表层**——真实回归踩到：`tool/call`、`turn/start`、
  `session/title` 都是 **log-only** 事件，按表层算会得出「工具调用 0 次、回合 0 次、标题为空」
  这种明显错误的概览。改用 `sessionQuery.readSession()`（一次读整份日志）后：
  工具调用 755、回合 13、标题正确。老部署没有 `readSession` 时降级为表层口径，并在摘要里
  明说「log-only 事件可能缺失」。
- 用户消息一律用 `isInjectedUserEvent` 过滤（注入的 runtime-context 不算「用户说了什么」）。
- 检索走 `filterEvents` 的**字面扫描**而不是 FTS 索引：不依赖 sqlite 索引能否建起来
  （真实遇到过 `SESSION_QUERY_PERSISTENCE_FAILED`），语义可预测（大小写不敏感、多词 AND、
  seq 升序 + `nextFromSeq` 翻页）。
- 失败语义与 `session_lookup` 共用 `resolveFailureSummary`（不唯一列候选、回查失败带原始错误、
  三种 id 写法提示），四个工具口径一致。

**验证**：

- 单测 **188/188**（新增 `test/inspect.test.mjs` 18 例：`eventRoleOf` / `eventTextOf` /
  `titleOfEvents` / `taskOfEvents` / `statsOfEvents` / 概览（含祖先、长会话提示、
  readSession 缺失降级、读失败不整体失败）/ 检索（AND、翻页、无命中、引擎报错、terms 收口）/
  读取（窗口、尾部、seq 不存在、缺 readEvent），每个输出都过运行时 schema 校验）。
- devkit headless 沙箱 + **真实会话日志**（拷入 `session-aa989be9` 与另一工作区的
  `session-062eb97a`）：
  - `session_overview` → 4468 事件 / user 17 / assistant 700 / 工具调用 755 / 回合 13 /
    跨度 2730 分钟，标题正确；
  - `session_search`（**跨工作区**，query=`commander-plan`）→ 命中 seq 176/180/181，
    带 `shadowed` / `log-only` 标记与片段，并给出「下一页从 seq 182 开始」；
  - `session_read`（seq 1，before=1，after=2）→ 正确返回 seq 0–3 并标出目标事件。

## 1.4.0 — 2026-11-16

### 新能力：顺着会话树读——子会话、子会话的子会话、以及（目标是子会话时的）上级会话

**诉求**（用户原话）：「通过会话 id 读取会话文件，还需要读取到对应会话的子会话和子会话的子会话，
如果是子会话需要知道他的上级会话。」

**现状核对**（先量真实语料，再动手）：
- 元数据早就有了：`traceSession` 的 `descendants` 是**递归**的（父在前、带 depth/parentId），
  祖先链也一直返回。实测根会话 `session-bc656a36` 有 11 个后代，其中 4 个是 d2（孙会话），
  输出里 `- [d2]` 缩进正确；子会话 `09d62f1a` 的祖先链是 2 层。全量扫描：526 个会话里
  89 个根、400 个 d1、**37 个 d2**——孙会话是真实存在的形态。
- 真正缺的是**内容**：嵌套会话只有「id + 标题 + 时间」，读不到它被交办了什么、最后做到哪。

**做法**（`lib/service.mjs`）：
- `nestedDigestOf()`：一次遍历算出「任务 + 最近 N 条消息」。任务 = 第一条用户消息（它的交办），
  最近消息用环形缓冲，不保留整段历史。
- `readNestedSession()`：逐个读谱系会话（祖先 + 全部后代，深度递归由 `flattenDescendants` 给出），
  单条失败只写进该节点的 `error`，**不让整次查询失败**（真实出现过某份日志损坏）。
- 读取范围与上限：默认 **开**（`includeNestedMessages`），每会话 **2 条**（`nestedMessageLimit`，
  上限 10），单次最多读 **20 个**谱系会话（`NESTED_SESSION_CAP`），超出部分记
  `nestedTruncated` 并在摘要里写「还有 N 个没读」。顺序读而不是并发读：每份日志都要整读一次
  （解压 + 重放校验），并发只会在 IO/内存上打尖峰，拿到的还是同一批数据。
- 摘要渲染：新增「### 谱系内会话内容」一节，每节 `#### [祖先 k] / [后代 dk] id · 标题` +
  「上级会话」+「任务」+「最近消息」；读失败的节点显示原始错误。
- 两个新参数写进工具描述（模型看得到「默认会读整棵树的摘要」）。

**验证**：
- 单测 **170/170**（新增 8 例：`nestedDigestOf` 的任务/最近消息语义、`clampNestedMessageLimit`、
  根会话读 d1+d2 内容、孙会话读祖先内容、`includeNestedMessages=false` 不读其他日志、
  `includeMessages=false` 不读谱系、超过 20 个的上限与 `nestedTruncated`、单节点读失败不影响其余，
  全部输出过运行时 schema 校验）。
- devkit headless 沙箱（真实 Loader + 真实 `sessionQuery` + 从本机拷入的真实三层谱系日志
  `session-bc656a36 → 477902f9/72d0ec01 → 09d62f1a/967b89b9/b7aec2bc/a0aec7e9`）：
  - 根会话 → 6 个后代的「任务 + 最近消息」全部读出（含 4 个 d2 孙会话），d2 节点带「上级会话」；
  - 孙会话 `09d62f1a` → 祖先链 2 层 + 两个祖先的「任务 + 最近消息」（`[祖先 1]`/`[祖先 2]`）。

## 1.8.3 — 2026-11-15

### 新增能力：会话 id 三种写法都认（修「按 id 读取不到」）

**现象**（真实事故，会话 `session-31874d86-f141-4c7c-962c-6ca39014bbb8` 的 seq 2699/2700）：

```
用户 seq 2690：session-559eb381-39ff-42bf-b3b6-4ae109b37eb1会话提到的 `dsh-desktop-control` 插件…
调用 seq 2699：session_lookup {"sessionId":"559eb381-39ff-42bf-b3b6-4ae109b37eb1"}
结果 seq 2700：❌ 找不到会话 `559eb381-39ff-42bf-b3b6-4ae109b37eb1`
```

**根因**：`session_lookup` 把 `sessionId` 原样交给 `sessionQuery.traceSession()`，而后者是
**精确匹配**（`tracing.ts` 里 `byId.get(sessionId)` 未命中就抛
`SESSION_QUERY_SESSION_NOT_FOUND`）。同一个会话在用户与模型手里有三种合法写法，指向同一份
日志，但字符串各不相同：

| 写法 | 从哪来 |
|---|---|
| `session-<uuid>` | 根会话在 header 里的真实 id；「复制会话 ID」复制的内容 |
| `<uuid>` | **子代理会话**的真实 id（`origin: "subagent"` 的会话没有前缀）；也是 `subagents/<uuid>/` 目录名 |
| `dsh-session-session-<uuid>.zip` | 会话导出文件名（`@` 引用 zip 时就是它） |

事故里模型把 `session-` 前缀丢了、还粘上了后面的中文（用户原话里 id 与正文之间没有分隔符），
于是整串精确匹配失败。**模型丢前缀是高频行为，工具却只接受唯一一种字符串**——这是工具的问题。

**修法**（`lib/service.mjs`）：

- 新增 `sessionUuidOf()`：从任意写法里取出 UUID（容忍路径、`.zip`、`session-` / `dsh-session-`
  前缀、以及 id 后面粘着的正文；大小写不敏感）。
- 新增 `matchSessionId()`：精确 id 未命中时，用 `sessionQuery.listSessions()` 按 UUID 回查语料库。
  返回 `found` / `ambiguous`（同一 UUID 命中多个会话时**报不唯一**，不随便挑一个）/
  `none` / `unavailable`（回查本身失败，把原因带出去）。
- 新增 `traceSessionById()`：**精确匹配仍是快路径**（不多付 listing）；只有
  `SESSION_QUERY_SESSION_NOT_FOUND` 才回查并重试。归一化成功时在摘要里明说
  「你给的 `X` 与真实 id `Y` 是同一个会话」，不悄悄改写。
- `lookupSession()` 改用 `traceSessionById()`，且后续 `readSurface()` 用**归一化后的 id**
  （否则元信息读到了、消息仍读不到）。
- `session_share` 的 `create` / `status` 同样归一化；分享记录落在**真实 id** 上，
  否则分享页按记录里的 id 读不到会话。
- 找不到时的提示补上三种写法的说明；回查失败时附上原始错误（「存储不可用」不再伪装成
  「会话不存在」）。
- 两个工具的 `sessionId` 参数描述写明接受三种写法（模型看到的就是它）。

**边界**：`session_resume_subagents` 没动——它查的是**在线 Agent**（不是历史），语义不同，
失败信息也不同。取消信号（`AbortError`）在回查里原样抛出，不会被记成「会话不存在」。

**验证**：

- 单测 **162/162**（新增 11 条：`sessionUuidOf` 三种写法 / 裸 UUID 归一化 / 导出文件名 /
  id 粘正文 / 子代理裸 UUID / 快路径不多列语料库 / 无 UUID 不回查 / 不唯一 / 回查失败 /
  取消原样抛出 / 分享记录落在真实 id）。
- devkit headless 沙箱（真实 Loader + 真实 `sessionQuery` + 从本机拷进去的真实会话日志）：
  - 裸 UUID → 归一化并带提示；完整 id → 无提示，两者其余内容一致；
  - `C:\…\dsh-session-session-<uuid>.zip` → 归一化成功；
  - 裸 UUID + `includeMessages=true` → 真的读到该会话最近消息（seq 1327/1329/1341），
    证明 `readSurface` 用的是归一化后的 id；
  - 事故会话 `31874d86` 的裸 UUID → 成功；
  - 全零 UUID → 「找不到会话」+ 三种写法提示，输出仍通过运行时 schema 校验。

## 1.8.2 — 2026-11-14

### 修复：免登录分享页在 DSH 0.2.2-rc.3 上会被认证拦掉

DSH 0.2.2-rc.3 给 `webServer.register({ kind, path, handler })` 加了 `auth` 字段，
**默认 `'required'`**：没有已认证 Peer 的请求会在**进入 handler 之前**被拒（无人决策
时 503）。依据：

```ts
// packages/host/webserver/src/index.ts:123-124
/** Defaults to required. Anonymous handlers may receive no Peer. */
auth?: WebAuthenticationRule
// :780-788
private authPolicy(auth, request) { return typeof auth === 'function' ? auth(request) : auth ?? 'required' }
… ?? (policy === 'anonymous' ? { kind: 'allow' } : { kind: 'deny', status: 503 })
```

`lib/public.mjs` 的 `GET /share/<token>` 是**免登录只读**路由（分享给没有 DSH 账号的人），
之前没写 `auth`，于是在 rc.3 上分享链接会在 handler 之前被拒 —— 分享功能整体失效。

**修法**：给这条路由显式加 `auth: 'anonymous'`。

- 匿名只免除**凭据**验证；Connection 的**来源**检查（Host/Origin 栅栏对匿名路由同样生效，
  `packages/client/connection/src/rpc-host.ts:87-95`）保持不变，所以安全语义没有放宽到
  "任何来源都收"。
- 三条有副作用的 RPC 通道（`/dsh-session-enhance`、`/dsh-session-enhance-retry`、
  `/dsh-session-enhance-context`）**保持默认 `required`**，没有顺手改成匿名。
- **向后兼容 rc.2**：已核对本机安装版 `app.asar` 里的
  `dsh-host-webserver/src/index.ts:445-452` —— `register()` 只做重复检查与
  `table.set(path, route)`，不读 `auth`，所以多写这个键在旧运行时上静默无害，
  不需要 feature-detect。

### 核对过但**未改**的部分（目标版本未变）

- `connection.admit()` 与 `PeerAdmission`（`{peer}` | `{rejection: 401|403|503}`）形状未变
  （`packages/client/connection/src/rpc.ts:121-123,225`），三条 RPC 通道里的双保险照旧。
- 分级压缩/按需修剪依赖的落库 API 未变：`session.append(type, data, opts)`、
  `session.eventAt` / `deriveEventMessage` / `surface.nodes` / `requestContext` /
  `requestHeader`（`packages/core/session/src/index.ts:562,745,809,1007,1028,1108`）、
  `agents.turnBoundaryOf(session).openTurnStartSeq`、`pruner.pruneContent`、
  `tokenMeter.measure|estimateMessage`。**本次不动压缩/修剪的落库逻辑**。
- 工具/服务面：`tools.register(definition)`、`settings.configure({auto}, fiber)`、
  `sessionQuery.traceSession|readSurface|readTitleSnapshots`、`sessions.get|flush`、
  `subagents.listDescendants|sendMessage`、`agents.get`、`compaction.compactNow|compactIfNeeded`、
  `commands.execute`、`webServer.getOrigin`、`webApp.getAdvertisedUrl` 全部仍在。
- `ctx.on(..., { prepend: true })` 仍在（`vendor/cordis/src/events.ts:111-118`）；
  无 `ctx.root` 用法；`ctx.get()` 仍返回 `undefined` 而非抛错。
- 浏览器半：`window.__ModuleLoader__.load` 入口不变；`@deepseek-ai/dsh-client-ui-primitives`
  的 `Button`/`Modal`/`Switch`/`Toast`/`SettingsForm`/`SettingsFormModel`（含 `bind`）仍在；
  四个槽位名（`conversation.session.header.utilities`、`conversation.input.right`、
  `conversation.input.left`、`plugins.bundle.config`）、`configForms.get|whileServed`、
  `connection.rpc.call`、`sessions.binding` 仍在；样式用自有 `data-dsh-enhance-*`
  选择器并在 dispose 时 `style.remove()`，不依赖 `data-plugin-css` 或生成的 CSS Module 类名。
- `agentTeams.listMembers` / `agentTeams.sendMessage` 早已在 rc.2 移除（本插件按
  `typeof === 'function'` 存在性兼容，rc.2 形状下 teammate 由 `subagents` 通道恢复），
  本次无需改动。

### 验证

`node --test` **150/150** 通过（新增 `test/routes.test.mjs` 3 例：分享页匿名声明、
分享 handler 自身仍只认 token、三条 RPC 通道保持 `required`）。真实 Loader 回归由
统一适配流程在目标版本运行时执行。


## 1.8.1 — 2026-11-13

修两个真实事故暴露的缺陷。**前者会写坏会话日志，后者会让「日志坏了」看起来像「会话是空的」。**

### 修复 1：修剪落在开放 turn 之外 → 会话日志被判 corrupt（数据损坏）

`lib/compact/host.mjs` 的按需修剪自己 append surface 替换事件：

```js
session.append('compaction/prune', { shadowedSeqs: [seq], ... });
session.append('tool/result', { ...event.data, message },
  { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
```

但没有检查**当前是否有开放的 turn**。DSH 的重放校验器对 surface 替换有硬规则：

```
if (openTurn === null) throw new SessionFormatError('tool/result replacement is outside an open turn')
```

于是只要修剪发生在 `turn/end` 之后（手动压缩 / `/compact`、或 turn 刚被用户取消的尾巴），替换事件就落到 turn 之外，**整份日志永久损坏**：`readSession` / `readSurface` 全部失败，会话历史读不出来，会话也无法冷恢复。

**真实事故（2026-11-13）**：会话 `session-61fde2b3…` 在用户取消 turn 11 之后跑压缩，7 对 prune+replace 落在 `turn/end` 之后（seq 428–441），整份日志被判 corrupt。

**修法**：新增 `isTurnOpen(agent)`，用官方投影 `agents.turnBoundaryOf(session).openTurnStartSeq` 判断；**turn 不开放时一律不剪**（按需路径与官方全量回退都不走，因为两者都 append surface 替换）。服务缺失（老版本 / 离线测试）时回退为「允许」，保持旧行为。

### 修复 2：`readSurface` 失败被静默吞掉 → 历史损坏伪装成「会话为空」

`lib/service.mjs` 的 `lookupSession` 原本 `catch { messages = []; }` —— 错误丢了，用户只看到「没有可读的语义消息」，会以为历史没了。

**修法**：把失败原因带进摘要——`⚠️ **读取会话表层失败**：<原始错误>`，并明确写「这**不是**『会话没有内容』——事件还在磁盘上，但当前读不出来」。表层读取成功但确实没有语义消息时，仍用原来的「可能为空」措辞。两种情形可区分。

### 验证

离线单测 **126/126** 通过。新增回归：

- `turn 已关闭时拒绝修剪`（一条事件都不写、也不回退官方全量修剪）
- `手动修剪 pruneAll 在 turn 已关闭时停手并标记 skippedOutsideTurn`
- `turn 开放时正常修剪`（守卫不误伤）
- `agents 服务缺失时保持旧行为`
- `表层读取失败必须把错误说出来，不能伪装成「会话为空」`
- `表层读成功但无消息时仍用「可能为空」措辞`

### 已知边界

- 本版只**防止**再次写坏，不自动修复已经损坏的日志。已损坏的会话用 `scripts/repair-session-log.mjs` 修（四道门禁、默认 dry-run、`--apply` 才写并先备份）。
- 修剪被跳过时压力仍在，下一次请求可能再次触发；这是有意的——宁可这次不压，也不能写坏日志。

## 1.3.0 — 2026-11-13

### 行为变化（用户需要知道的一条）：`autoCompact` 关闭 = **交还官方自动压缩**

1.2.1 及以前，关闭 `autoCompact` 时插件的守卫会对官方的主动压力压缩返回 `null`，等于
**把官方 80% 的兜底也一起关掉了**，只剩 L3（请求被提供方拒绝后才救）。这是「装插件 +
开关关着」这个中间态最危险的地方：用户以为「维持原样」，实际是「没有任何主动压缩」。

1.3.0 起守卫改成三态仲裁：

| 情形 | 行为 |
|---|---|
| 非 `pressure`（溢出恢复 / 手动 / 切模型） | 原样转发（安全网永不拦） |
| `pressure` 且**关闭** `autoCompact` | **转发给官方**（关 = 没装插件） |
| `pressure` 且**打开** `autoCompact`，调用方是官方监听 | 返回 `null`（插件独占，避免同一窗口压两次） |
| `pressure` 且**打开** `autoCompact`，调用方是本插件 | 放行 |

顺带修掉一条更隐蔽的双压缩：以前开关打开时，插件 `prepend` 先压一次、官方 pre-step 监听
随后**又**调一次 `compactIfNeeded`；当官方阈值低于插件阈值（小窗口）时同一请求窗口会压两次。

### 修复

- **R7：手动压缩不再「先剪后失败」。** 以前 `pruneAll` 在**还不知道有没有可压缩范围**之前
  就执行：对一个没有可压缩历史的会话点压缩，会永久剪掉工具结果中间段、然后返回 `NO_RANGE`
  ——压缩没发生，损失发生了。现在只有压力达到 L1 阈值才修剪（`pruneIfNeeded`），跳过时
  结果里带 `pruneSkipped: true` + `pruneReason`。
- **R9：分享页不再把机器摘要伪装成用户发言。** 压缩检查点落地的是 `user/message`
  （`source.kind === 'compact-checkpoint'`），以前会以 `user` 角色出现在分享页。现在映射成
  `summary` 角色，并剥掉「This is an automatically generated checkpoint…」引导语与
  `<compacted-summary>` 标签（`messagesOf` / `checkpointTextOf`）。
- **R4：阈值公式与官方逐字对齐。** 以前是 `窗口 − 输出预留`，官方是
  `min(窗口 × 比例, 窗口 − 预留 − headroomTokens 65536)`。1M 窗口下两者恰好相等，但小窗口
  下官方会在 ~54k 就压、旧公式要等到 ~96k（等于接管后把兜底阈值推后了）。窗口小于压缩余量
  时返回 `NO_PRESSURE_BUDGET`（官方在同样配置下抛 `TargetPressureConfigError`，不压缩）。

### 新能力

- **按需修剪（L1 从新到旧，省够就停）。** 以前 `pruneSession` 会把**所有**超预算工具结果
  一次换掉，包括很早的节点——表层替换会让从第一个被替换 token 起的前缀缓存全部失效，等于把
  断点推到最前面。现在从新到旧剪、省够目标就停；前提缺失（自定义 pruner / 无 tokenMeter）时
  自动回退官方全量修剪。替换协议与官方一致（`compaction/prune` 影子价格 + `surface.replace`
  + `sourceEventSeqs`）。
- **`pruneRatio` / `compactRatio` 可配**（volatile，改后热更新）。设置页仍只有「自动压缩」开关；
  两个比例通过 profile 补丁设置，例如
  `- id: dsh-session-enhance` + `config: { pruneRatio: 0.7, compactRatio: 0.85 }`。
- **决策可见**：`get` RPC 新增 `lastDecision` / `lastPruned` / `headroomTokens`，动作行
  tooltip 直接显示「最近一次决策：none（AUTO_OFF）」这类信息——「为什么这一轮没压」终于有答案
  （`AUTO_OFF` / `NO_MEASUREMENT` / `NO_WINDOW` / `NO_PRESSURE_BUDGET` / `BELOW_PRUNE_RATIO` /
  `NO_PRUNER` / `NO_COMPACTION` / `BREAKER_OPEN`）。

### 用户需要做什么

- **无需改配置。** 但如果你此前**故意**用「关掉开关」来禁用一切自动压缩：现在关掉开关等于
  交还官方（官方会在 80% 自动压缩）。想彻底不压，需要停用本插件的压缩行或把官方的
  `compaction-basic` 设为 `auto: false`。
- 升级包并**重启 DSH**（client 清单是服务器启动时的快照）。

### 验证

- 单测 **142/142**（新增：仲裁器三态、`pruneIfNeeded` 跳过/执行、按需修剪新到旧与「省够即停」、
  官方公式对齐（1M / 128k 两组）、`NO_PRESSURE_BUDGET`、检查点 → summary 角色与去标签、
  `lastDecision` / `AUTO_OFF`、Config 三个 volatile 字段）；
- `node --check` 通过（index.js / client.js / 三个 lib 文件）；
- devkit headless 沙箱真实 Loader，两组强制低阈值回归：
  - **开**（`autoCompact:true` + `pruneRatio:0.0001`）：会话日志出现 **2 条 `compaction/prune` +
    2 条 `surface.replace`**，被剪的工具结果里出现官方 `[... tool result middle pruned ...]` 标记，
    `compaction/summary` = 0（L2 阈值故意留在 0.99）——证明按需修剪在真实 Loader 里真的执行；
  - **关**（`autoCompact:false` + 官方 `thresholdRatio:0.0001`）：出现 `compaction/start` 与
    `compaction/end`（end 带 `error: summary is not smaller than the shadowed content`，是这个极端
    阈值下官方安全网的预期拒绝）——证明守卫在关闭时**转发**给了官方，而旧版本这里返回 `null`、
    根本不会出现 compaction 事件；
- devkit web/UI 沙箱：`dsh-session-enhance@1.3.0` client 半进页面清单、控制台 0 错误、详情页
  显示 v1.3.0、自绘设置卡「自动压缩」正常渲染。

## 1.2.1 — 2026-11-13

### 新能力：第三个组件「中断重试」（补官方「继续生成」不覆盖的主动停止）

DSH 0.2.2-rc.2 官方的「继续生成」只在**失败**后可继续（`turn/end` 的 `reason.kind === 'error'`，
且错误码属于 RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / EMPTY_RESPONSE / STREAM_CLOSED，并且
有已准入的用户工作）；用户主动点「停止」的一轮是 `aborted`，官方不给入口。1.2.1 新增独立组件
「中断重试」补这个空缺。

- **新 Loader 行** `dsh-session-enhance-retry`（name `dsh-session-enhance/retry`，显示名
  「中断重试」）：Loader 行从 2 行变 3 行，可单独启停；
- **RPC 通道** `/dsh-session-enhance-retry`（端点 `pending` / `retry` / `diag`）；
- **事件判定**：监听 `session/event`，`turn/end` 且 `reason.kind === 'aborted'` 且
  `reason.reason.kind === 'user'` 时记录「可重试」；`turn/start` 或新的用户消息到来即作废；
- **记录只在内存里，TTL 30 分钟**：中断后没人点就过期；Host 重启后记录丢失（需重新触发一次停止）；
- **界面入口**：composer 右侧的「重试」按钮（槽位 `conversation.input.right`，主按钮之前，
  **不遮挡**官方的发送 / 「继续生成」按钮），三态 `ready` / `busy` / `failed`，选择器
  `data-interrupted-retry`；
- **点击后的语义**：Host 用 `agent.followup()` 发一条中性 user 消息（「上一轮被用户中断。
  请从中断处继续完成，不要复述已完成的部分。」）驱动**新的一轮**——历史里会多这条消息，
  不是原地重试；
- **与官方分工**：官方 = 失败，本组件 = 中断（`aborted` + 用户主动停止），两者互斥、不会对
  同一轮同时出现；失败永远交给官方；
- 组件停用后浏览器半的能力探测返回 405，按钮换成隐藏占位（`data-interrupted-retry="hidden"`）。

### 用户需做什么

- **无需改配置**；升级包并**重启 DSH** 生效（client 清单是服务器启动时的快照，刷新页面不够）；
- 注意 `- id: dsh-session-enhance-retry` 在 5.0 被移除后于 5.2 重新用于本组件：profile 补丁层
  里留着的 `disabled: true` 现在表示停用「中断重试」（想启用就删掉该行）。

### 验证

- 单测 **130/130**（新增 `test/retry/*` 21 例 + entries 三入口 1 例）；
- `node --check client.js` 通过；
- devkit headless 沙箱真实 Loader：合成树 3 行（`dsh-session-enhance` / `-share` / `-retry`），
  任务正常完成（logger 不落 stderr，行激活证据由 UI 沙箱提供）；
- devkit web/UI 沙箱：`dsh-session-enhance@1.2.1 is loaded`、控制台 0 错误、
  `[data-interrupted-retry]` 隐藏占位存在（槽位注册成功）、详情页「包含的组件
  共 3 个 · 3 运行中」（会话增强 / 会话分享 / 中断重试）、当前版本 1.2.1；
- web 沙箱（真实 HTTP）：页面内 `POST /dsh-session-enhance-retry/pending` 返回 200 业务信封
  `{pending:false,recoverable:null}`。

## 1.6.1 — 2026-11-12

### 行为变化：移除标题栏「恢复子智能体」按钮（工具保留）

「恢复子智能体」不再有界面入口，恢复只能由模型调用工具 `session_resume_subagents` 完成。

- **移除标题栏按钮**：`conversation.session.header.utilities`（order -12）上的「恢复子智能体」
  覆盖按钮删除——父会话不再显示「恢复子智能体（N）」，子会话也不再显示「恢复本子智能体」；
- **移除浏览器半 RPC 通道** `/dsh-session-enhance-subagent`（Host 侧 `installSubagentChannel`
  一并删除），浏览器端的 `list` / `resume` / `diag` 端点不再存在；
- **界面选择器消失**：`data-session-resume`；
- **词典删除**：`resume.*`（`button` / `self` / `busy` / `done` / `partial` / `failed` /
  `parentOffline` / `none`）；
- **保留且行为不变**：模型工具 `session_resume_subagents`（参数与 `dryRun` 语义不变）、
  `lib/subagent/host.mjs` 的 `createSubagentHandler`；`session_lookup`、复制会话 ID、
  会话分享、分级上下文压缩均不受影响。

### 用户迁移

- **无需改配置**：Loader 行仍是 2 行、没有 profile 补丁变化、没有新增/删除设置项；
- 需要恢复子智能体时，让 Agent 调用工具即可（例如「用 `session_resume_subagents` 先 `dryRun`
  列出离线子代理，再恢复它们」）；
- 浏览器半随包更新后旧按钮自动消失；若仍看到按钮，重启 DSH / 刷新页面（client 清单是
  服务器启动时的快照）。

### 验证

- 单测 **108/108**（`SUBAGENT_RPC_CHANNEL` 常量用例改写为「恢复文案稳定」，计数不变）；
- `node --check client.js` 通过；
- devkit headless 沙箱真实 Loader：合成树仍 2 行，`session_resume_subagents`（`dryRun`）
  实调返回「子智能体共 0 个，可恢复 0 个」；
- devkit web/UI 沙箱：`dsh-session-enhance@1.6.1 is loaded`、控制台 0 错误、页面无
  `[data-session-resume]`、详情页「包含的组件 共 2 个 · 2 运行中」、当前版本 1.6.1
  （web 沙箱无可用模型、未能创建会话，标题栏按钮未实操；静态确认分享/复制槽位注册仍在）。

## 1.2.0 — 2026-11-12

### 破坏性变更：移除「失败重试」组件

DSH 0.2.2-rc.2 官方已内置失败恢复，本插件不再自带重试，因此这是 major。

- **Loader 行从 3 行变 2 行**：`dsh-session-enhance-retry` 行移除，只剩
  `dsh-session-enhance`（会话增强）与 `dsh-session-enhance-share`（会话分享）；
- **`exports` 移除** `./retry`、`./retry/locale/*.json`、`./retry/icon`；
- **RPC 通道 `/dsh-turn-retry` 消失**（含 `pending` / `retry` / `diag` 端点）；
- **界面选择器消失**：`data-turn-retry`、`data-dsh-turn-retry-button`，composer 里不再有
  重试覆盖层；
- 删除模块：`retry/index.js`、`retry/locale/`、`lib/retry/*`、`test/retry/*`；
- 保留且行为不变：会话增强（复制会话 ID、`session_lookup`、`session_resume_subagents`、
  分级上下文压缩）、会话分享。

### 为什么移除

- 官方 composer 的 `retry(failureSeq)` 与会话 API 的 `conversationContinuation` 投影已经覆盖
  「失败后继续」：空 `prompt.content` 在 queue 模式下会为符合条件的失败空闲会话开新一轮，
  并记录一条 `source.kind: 'retry'` 的空 user 消息，用户可见文案是「继续生成」
  （`input.continue`）；
- 再维护一套覆盖层 + `agent/request-error` 闸门 + 独立 RPC，只会和官方按钮抢位置、多一层
  状态机与回归面，没有净收益。

### 用户迁移（必须做）

1. 删除 profile 补丁层里指向已移除行的 override：

   ```yaml
   - id: dsh-session-enhance-retry
     disabled: true
   ```

   该 Loader 行已不存在，**整条删掉**（不是改名）。
2. 更新 / 重装插件并执行 `pnpm install`；
3. **重启 DSH**（client 清单是服务器启动时的快照，刷新页面不够）。重启后
   「设置 → 插件 → 会话增强 → 包含的组件」只剩 **2 个**（会话增强 / 会话分享）。

### 边界

官方「继续生成」只覆盖**失败**，不覆盖**用户主动停止**；官方的继续是新一轮（历史里多一条
`source.kind: 'retry'` 的空 user 消息），不是 4.x 的原地重试。`CONTEXT_WINDOW_EXCEEDED`
是确定性失败，重发只会再次超长，请用压缩能力（自动 / 手动分级压缩）处理。

### 验证

- 单测 **108/108**（原 167；`test/retry/*` 58 条 + `test/entries` 1 条，共 59 个用例随组件删除）；
- devkit headless 沙箱真实 Loader：合成树只剩 2 行 Loader 行（`dsh-session-enhance` /
  `dsh-session-enhance-share`）、`session_lookup` 实调返回当前会话摘要；
- devkit web/UI 沙箱：`dsh-session-enhance@1.2.0 is loaded`、控制台 0 错误、页面无
  `[data-turn-retry]` 且 `dataset.dshTurnRetry` 为 undefined、详情页「包含的组件
  共 2 个 · 2 运行中」（会话增强 / 会话分享）、当前版本 1.2.0。

## 1.1.9 — 2026-11-12

### 修复：适配 DSH 0.2.2-rc.2（恢复子智能体列举在 rc.2 静默失效）

- **`ctx.agents.roots()` 在 0.2.2-rc.2 被移除**（同批移除 `isOwnedBy()`，`enter(agent, owner)`
  改为 `enter(agent)`）：重试闸门用它判断「只给根会话显示重试按钮」，有 `typeof` 守卫不会崩，
  但 `rootsIncludes` 恒为 `null` → `not-root-agent` 否决失效，子代理会话也会出现重试按钮。
  新增 `detectRootAgent()` 按三代信号回退：`agents.roots()`（rc.1）→
  `subagents.rootOf(agent) === agent`（rc.2：rootOf 返回 agent 所在子智能体树的 live root）→
  会话头 `origin !== 'subagent'`（两服务都缺时兜底；fork 会话的 `parentSession` 有值但
  `origin` 不是 subagent，仍算根）。`diag` 的探测快照新增 `rootProbe`（`via` 字段说明走哪一代）。
- **`subagents.listChildren()` 在 0.2.2-rc.2 被移除**，服务上只剩
  `listDescendants(rootSessionId)`（递归返回全部后代，每行带 `depth` 与
  `kind: 'child' | 'diagnostic'`）。「恢复子智能体」的列举原来只在
  `typeof listChildren === 'function'` 时执行——rc.2 下该守卫直接跳过，整条列举路径
  永远返回空，标题栏按钮再也不出现。现在新增 `listDirectChildren()`：优先
  `listDescendants` 并过滤 `kind === 'child' && depth === 1`，再回退旧 `listChildren`。
- **Team 服务在 0.2.2-rc.2 只剩任务板**：`agentTeams` 只暴露
  `isEnabled` / `setEnabled` / `createTask` / `getTask` / `listTasks` / `updateTask`，
  `listMembers` / `sendMessage` 已移除，teammate 就是普通 subagent。列举与恢复改走
  `subagents` 通道；rc.1 的 legacy team 路径按存在性保留兼容。子会话恢复自身时
  `kind` 归为 `subagent`，名字取自父会话 catalog。
- `diag` 端点新增 `subagentListing`（`listDescendants` / `listChildren` / `none`），
  升级后可直接看出走的是哪一代列举 API。
- **运行时上下文过滤**：补 rc.2 精确文本的单测（`<system-reminder>` 包装的首份快照、
  后续快照、`Current runtime context: none.` 清空提醒），并给 rc.1 未包装的清空提醒
  补 `Current runtime context:` 冒号前缀兜底（原前缀是句号，匹配不到）。
- 工具 schema 文案更新：`kind` / `name` 说明 0.2.2-rc.2 起 teammate 就是 subagent。

### 已核对、无需改动

- `session-append-overloads`：本插件不包装 / 替换 `Session.append`（全仓无 `.append =`），
  不涉及。
- `attachment-error-codes`：重试规则只把 `CONTEXT_WINDOW_EXCEEDED` 当确定性失败否决，
  没有把 `UNKNOWN` 当兜底类别；`summarizeFailure` 原样透传 `failure.code`，所以
  `ATTACHMENT_*` / `INVALID_IMAGE` / `IMAGE_TOO_LARGE` 会正常显示，无需 `isAttachmentError`。
- `interrupt_agent` 默认关闭 / Team 工具新形态：本插件文档未教用户使用
  `spawn_teammate` / `interrupt_agent` 等旧工具名，仅概念性提到 teammate。
- `web-search-billing`、`plugin-update-method`（`BundleInfo.updatable`）、
  `package-export-cleanup`、`window-drag-regions`：与本插件无关（后两项已逐个确认）。

### 验证

- 单测 **167/167**（新增 rc.2 服务形状、runtime-context 与 rc.2 判根用例）。
- devkit headless 沙箱真实 Loader 回归（见 README「验证记录」1.1.9 行）。

## 1.1.8 — 2026-11-11

### 新能力：熔断、多级预警，响应式压缩与开关解耦（对齐 Claude Code 五级压缩）

参考 Claude Code 的五级渐进式上下文压缩（Snip → MicroCompact → Context Collapse →
AutoCompact → Reactive Compact）补齐 4.5 的工程缺口：

- **自动压缩熔断**：连续 3 次摘要失败后暂停主动自动压缩（L2），避免「每步重试、
  一轮几十次失败调用」——真实事故里一个会话曾因此打了 160 次失败的摘要请求。
  熔断在下一轮（agent idle）重置；手动压缩成功或溢出恢复成功也会清零。
- **响应式压缩（L3）与开关解耦**：`autoCompact` 关闭时仍处理
  `CONTEXT_WINDOW_EXCEEDED`（先压缩再重试，错误扣留），与 README 里「L3 是安全网」
  的说法一致；每轮最多一次。
- **多级预警**：官方「上下文已用」面板的动作行在压力 ≥ 有效窗口 90% 时显示
  「上下文即将用尽」；熔断打开时显示「自动压缩已暂停」，title 给出失败次数与重试方式。
- `get` 端点新增 `warningRatio` / `effectiveWindow` / `autoFailures` / `breakerOpen`；
  手动压缩成功后重置熔断并刷新面板状态。

### 与 Claude Code 五级压缩的对照（README 有完整表）

| CC | 本插件 / DSH |
|---|---|
| Snip 历史剪除 | 未实现：DSH 表层只能替换不能删除，直接写事件会绕过 compaction seam |
| MicroCompact 微压缩 | L1：官方 `toolResultPruner` 批量修剪（压力 ≥ 60%） |
| Context Collapse 上下文折叠 | 未单独实现：DSH seam 只有摘要替换；官方 `compactIfNeeded` 本身即「摘要最旧范围 + 保留近期尾部」 |
| AutoCompact 自动压缩 | L2 + 4.6 熔断；摘要提示词与压缩后回填由官方后端决定，本插件不改 |
| Reactive Compact 响应式压缩 | L3：`CONTEXT_WINDOW_EXCEEDED` 恢复，4.6 起与开关解耦、每轮一次 |

### 验证

- 单测 **156/156**：新增熔断（3 次失败→暂停→下一轮重置）、成功清零、溢出恢复在
  `autoCompact` 关闭时仍介入、`statusFor`/`effectiveWindowFor`、`get` 新字段。
- `node --check` 通过；README 补充五级对照与未实现项的原因。

## 1.4.1 — 2026-11-11

### 新能力：分级上下文压缩（自动 + 手动，批处理单次断点）

参考 Claude Code 的分级压缩与 `dsh-ebbing-context` 的「批处理（一次性断点）」原则，把
4.1–4.3 的单一手动压缩改造成三级机制：

- **L1 微压缩**：压力 ≥ 有效窗口的 60% 时，调用官方 `ctx.toolResultPruner.pruneSession(session)`，
  一趟扫描把**所有**超预算工具结果一起替换——不调用模型。
- **L2 深度压缩**：压力 ≥ 80% 时，调用官方 `ctx.compaction.compactIfNeeded(agent, 'pressure', signal)`：
  它先修剪全部可剪工具结果、再摘要最旧范围，两者在**同一个压缩事务**里完成（一次
  `compaction/start` … `compaction/end`，只换一次表层）。L1 与 L2 在同一次 `agent/pre-step`
  内完成，下一次请求看到最终表层 ⇒ **只断一次前缀缓存**。
- **L3 溢出恢复**：提供方返回 `CONTEXT_WINDOW_EXCEEDED` 时调用
  `compactIfNeeded(agent, 'context-overflow', signal)`，表层前进后返回 `{kind:'retry'}`
  让请求重试（每轮最多一次）。

**有效窗口** = 模型窗口 − 输出预留（最近 `request/header` 的 `maxTokens`），阈值按比例判定。
服务解析优先 `agentPresets.serviceFor(agent, 'compaction' | 'toolResultPruner')`（标准模式下
压缩实例在 preset 的隔离组里），取不到回退 Host 平面。

### 设置页：「自动压缩」开关（默认关闭）

- Host 半新增 `Config`（schemastery）：`autoCompact: z.boolean().default(false).volatile()`；
  行 id `dsh-session-enhance` 即设置命名空间；`configure({auto:false})` 关掉自动生成页。
- 浏览器半在 `plugins.bundle.config`（key = 包名）注册自绘卡片，用 `SettingsFormModel`
  做「暂存 → 保存」，走官方 configForms → profile patch 热更新，**不需要重启**。
- 默认关闭：关闭时本插件不做 L1/L2 主动自动压缩，手动压缩仍可用；**L3 溢出恢复与切模型
  压缩作为安全网保留**。

### 自动压缩守卫（让开关真正生效）

web 形态下 `compaction-basic` 由 preset 的 `isolate` 组提供，profile patch 的 id 定向覆盖
打不到它。因此驱动在运行期给 agent 可见的 compaction 实例包装 `compactIfNeeded`：开关关闭时
只把 `trigger === 'pressure'`（主动自动压缩）拦成 `null`，`context-overflow` 与 `compactNow`
（手动 `/compact`）不受影响；插件卸载时恢复原方法。

### 手动压缩也分级

点「压缩」时先做 L1 批量修剪（不调模型），紧接着执行官方 `/compact`（L2 摘要）；结果提示
同时报「已清理 N 个工具输出；压缩 M 项，释放约 T tokens」。官方「上下文已用」面板的动作行
还会显示「自动压缩：开/关」与两级阈值。

### 依赖与清单

- 新增依赖 `@deepseek-ai/schemastery`（Host 半声明 Config 用；profile 里没有 `@deepseek-ai/*`，
  必须装进本包 `node_modules`）。
- `dsh.client.inject` 增加 `@deepseek-ai/dsh-client-ui-settings` 与
  `@deepseek-ai/dsh-client-ui-plugin-manager`；client 半 `inject` 增加 `configForms`。

### 验证

- 单测 **152/152**：新增 `test/compact.test.mjs` 15 条（阈值边界、有效窗口、配置读取、
  L1/L2/L3 行为、异常吞掉、守卫安装/恢复、溢出重试上限、pruneAll/describe/diag），
  `test/entries.test.mjs` 新增 Config/设置策略断言，`test/context.test.mjs` 覆盖新的
  `get`/`compact`/`diag` 字段。
- `node --check index.js client.js` 通过；`Config.dict.autoCompact` 实测
  `type=boolean / volatile=true / default=false`，`new Config({}).autoCompact.get() === false`。
- devkit headless/web 沙箱回归见提交说明（真实 Loader 加载、设置页卡片出现、开关保存后
  Host 读到新值）。

## 1.4.0 — 2026-11-10

### 新能力：恢复被终止的子智能体

重启 / 长任务中断之后，子智能体（`subagent` 工具派生的子会话、Agent Teams 的 teammate）
的会话日志还在，但进程内 Agent 已消失。DSH 的恢复规则是：**只有父级**对「直接可继续子级」
发送 continuation 消息才会冷恢复（`dsh-subagent` / `dsh-experimental-agent-team` 的
`sendMessage`）；UI 直接打开子会话会被 `dsh-api-session-controller` 以
`ApiSessionSubagentOwnership` 拒绝。本插件补上这条通道：

- **标题栏按钮**（`conversation.session.header.utilities`）：
  - 父会话里有离线可恢复子智能体时显示「恢复子智能体（N）」→ 逐个冷恢复；
  - 子会话里父级在线时显示「恢复本子智能体」→ 经父会话恢复自己；
  - 恢复中禁用，完成后 Toast 报成功/失败数（含错误码）；无目标不渲染。
- **工具 `session_resume_subagents`**：`sessionId?` / `targets?` / `dryRun?`，让模型也能
  列出并恢复（主会话让 Agent 自主恢复子代理）。
- Host 新 RPC 通道 `/dsh-session-enhance-subagent`（`list` / `resume` / `diag`）：
  - `list` 合并两路发现：`agentTeams.listMembers`（teammate，行含 id/name/status）与
    `subagents.listChildren`（continuable 子会话，行含 id/label/mode），并用 `agents.get`
    标记在线状态；
  - `resume` 父会话模式：`agentTeams.sendMessage(lead, { target: name })` 与
    `subagents.sendMessage(parent, childId, ...)`；子会话模式：读取 `parentSession`，
    由在线父级发送；父级离线 → `PARENT_NOT_LIVE`，已在线 → `ALREADY_LIVE`，
    非可继续目标 → `NOT_RESUMABLE`；
  - 恢复内容是一条中性的「继续」消息（与重试半同文案），preset/工具限制/模型都由子会话
    自己的 descriptor 决定，不复制历史、不重建 agent。
- 服务均为软依赖：`subagents` / `agentTeams` / `sessionQuery` 缺失时对应能力返回明确错误码。

### 验证

- 单测 **135/135**（新增 `test/subagent.test.mjs` 8 条：父/子两种 list、父级离线、
  team+subagent 混合恢复、`targets` 过滤、`PARENT_NOT_LIVE`、`ALREADY_LIVE`、diag）。
- `node --check` 通过。
- devkit headless 沙箱：真实 Loader 里调用 `session_resume_subagents`（dryRun）验证工具注册
  与严格 schema 校验通过（详见提交说明）。

## 1.3.0 — 2026-11-10

### 手动压缩改为执行官方 `/compact` 命令（参考 Claude Code 的 /compact 机制）

1.2.1 的「压缩上下文」按钮直接调 `ctx.compaction.compactNow()`：压缩本身没问题，但它绕过
了官方命令链路，聊天里没有 `command/run` / `command/done`，也就没有命令反馈与
「`sourceEventSeq` → 压缩摘要卡片」的关联。Claude Code 的 `/compact` 是一条命令：执行后
对话里能看到压缩状态与摘要。本版对齐这一机制：

- Host 的 `context.compact` 端点**优先走 `ctx.commands.execute(agent, '/compact', [], signal)`**，
  与用户在输入框里敲 `/compact` 完全同一条链路（command/run → compactNow → command/done）；
  聊天里因此会出现官方命令反馈与压缩摘要卡片（带 `sourceCommandId` 关联）；
- 只有 `/compact` 命令未注册（未启用 `dsh-command-compact`）时，才回退到直接调用
  `ctx.compaction.compactNow()`，行为与 4.2 一致；
- 结果解析：成功文案 `Compacted N history items (~M tokens).` 解析成 `items` / `tokensSaved`
  供面板行显示中文提示；`No compactable history yet.` 映射为 `NO_RANGE`；失败文案按关键短语
  映射回稳定错误码（`BUSY` / `CANCELLED` / `CHANGED` / `SUMMARY_FAILED` / `COMMIT_FAILED` /
  `PERSISTENCE_FAILED`），不会把命令的英文提示当成 code 抛给界面；
- `diag` 增加 `hasCommand` 字段；`get` 的 `canCompact` 现在认可「命令可执行」这一路径
  （不再要求必须有 `compaction` 服务直连）。

### 验证

- 单测 **127/127**（新增：命令成功解析、`NO_RANGE` 识别、失败文案→错误码映射、命令未注册时
  回退服务调用；`diag` 断言补 `hasCommand`）。
- `node --check client.js` / `lib/context/host.mjs` 通过。
- devkit web/UI 沙箱（真实 Loader + 真实浏览器，启用 `compaction-basic` / `command-compact`）：
  验证动作行注入与点击链路（命令路径在沙箱里会因无模型 key 返回 `SUMMARY_FAILED`，属预期的
  业务结果，详见提交说明）。

## 1.2.1 — 2026-11-09

### 手动压缩改到官方「上下文已用」面板里（对齐官方风格）

1.2.0 在 composer 左侧自绘了一个「上下文 42% · 压缩」小部件；但 DSH 0.2.2 起官方
composer 下方自带 ContextMeter（圆环 + 百分比 + 点开的明细面板：系统提示词 / 工具定义 /
对话消息），自己再显示一遍百分比既重复又不像官方。本版：

- **移除**左侧自绘的百分比/压缩小部件；
- 在官方 ContextMeter 面板**末尾注入一行「压缩上下文 [压缩]」动作**，字号 / 行高 / 色板 /
  分隔线全部沿用官方 ContextMeter 的 token（`--dsw-alias-label-secondary`、
  `--dsw-alias-border-l1`、`12px/20px`、`--dsw-radius-sm`），外观与官方 row 一致；
- 点击行为不变：Host `ctx.compaction.compactNow()`（与官方 `/compact` 同一实现）；
  行内先显示「压缩中…」，完成后「已压缩 N 项，释放约 M tokens」，无范围时「没有可压缩的历史」，
  压缩服务缺失时按钮置灰并提示；
- **实现方式**：官方面板由 `dsh-client-ui-conversation` 内置渲染、portal 到 body，
  没有对外 slot，因此按稳定 DOM 特征识别（`role=dialog` + `<dl>` + 文本含百分比），
  用 `MutationObserver` + 800ms 兜底轮询注入；面板关闭/重渲染自动补回，卸载时清理
  观察器 / 样式 / 节点。官方换结构时最坏只是这一行不出现，不影响官方 meter；
- 空会话跟踪：仍在 `conversation.input.left` 挂一个隐藏的 session tracker（记录"当前会话
  是谁"，压缩动作按它发 RPC），但不渲染任何可见内容。

### 修复（开发期踩坑）

- 注入行最初无条件重写 `textContent`，而 `MutationObserver` 观察整棵 body →
  「写 → 观察 → 再写」无限循环，直接把页面主线程卡死（沙箱里实测到 60s 无响应）。
  现在只在值变化时写 DOM，并忽略仅发生在动作行内部的 mutation，观察器可收敛。

### 验证

- 单测 **123/123**；`node --check client.js` 通过。
- devkit web/UI 沙箱：`dsh-session-enhance@1.2.0` 升级后 client 半加载 0 console 错误；
  用与官方同形状的模拟面板（`role=dialog` + `<dl>` + 62%）验证：动作行被追加到面板末尾、
  文案「压缩上下文 / 压缩」、title 正确；点击后 Host 真实执行 `compactNow` 并回显
  「没有可压缩的历史」（沙箱无模型 key，属预期的业务结果）。
- 真实官方面板的外观需要在有 contextPressure 的实机上确认（本版用户截图即该面板）。

## 1.2.0 — 2026-11-09

### 新能力：composer 的「上下文用量 + 手动压缩」

真实事故（`session-3b342fc5`，2026-11-09）：64 轮 / 658 步的会话堆到 128 万 tokens，
超过模型 104 万窗口，提供方直接返回 `CONTEXT_WINDOW_EXCEEDED`，这一轮只能失败；
而"继续/重试"只会把输入变得更长。根因之一是本 profile 的官方压缩栈（
`dsh-compaction-basic` / `dsh-command-compact` / `dsh-compaction-tool-result-pruner`）
一直处于停用状态，且界面上看不到上下文用量。

本版在「会话增强」主组件里新增（无新 Loader 行）：

- **上下文用量**：composer 左侧显示「上下文 42%」，数据来自 Host 的
  `ctx.tokenMeter.contextPressure()`（估算请求输入 / 模型窗口）；≥70% 橙色、≥85% 红色，
  悬停显示 `已用 / 窗口（百分比）`。
- **手动压缩按钮**：点「压缩」调用 `ctx.compaction.compactNow()`（与官方 `/compact`
  同一实现），完成后提示「已压缩 N 项，释放约 M tokens」并刷新用量；会话忙 / 压缩进行中
  置灰，无压缩服务时提示「压缩不可用：当前部署未启用压缩插件」。
- Host 新 RPC 通道 `/dsh-session-enhance-context`（`get` / `compact` / `diag`），
  挂在第一行（会话增强）而不是 share/retry 行；`tokenMeter` / `compaction` 都是软依赖。
- **重试不再处理上下文溢出**：`CONTEXT_WINDOW_EXCEEDED` 是确定性失败，4.1 起既不开闸门、
  也不写 recovery（否则按钮会诱导用户再发一次同样超长的输入）。处理方式是手动压缩或
  开启官方自动压缩。
- README 补充前置条件（启用 `dsh-compaction-basic` 以自动压缩）与事故复盘。

### 验证

- 单测 **122/122**（新增 `test/context.test.mjs` 12 条：用量字段、压缩成功/`NO_RANGE`/
  `COMPACTION_UNAVAILABLE`/错误码映射/无 live agent、RPC 信封与 401/404；retry 新增
  「上下文溢出不给重试/不记 recovery」）。
- devkit web/UI 沙箱：client 半 `dsh-session-enhance@1.2.0 is loaded`、0 console 错误、
  `[data-session-context]` 小部件已注册、`/dsh-session-enhance-context/diag` 真机返回
  `{hasCompaction, hasTokenMeter}`（详见提交说明）。
- 活 profile：启用 `dsh-compaction-basic` + `dsh-command-compact`，使手动/自动压缩可用；
  重启后新 client 半生效。

## 1.1.9 — 2026-11-09

文档与验证记录更新（无行为变更）：README 的 1.1.8 验证表补上实测证据（单测 110/110；
devkit headless 沙箱三行 Loader 行与 `session_lookup`；web/UI 沙箱 client 半清单、
`dshTurnRetry=1.1.8`、「会话增强 v1.1.8」卡片与三组件运行中；活 profile 三条路由状态）。

## 1.1.8 — 2026-11-09

**破坏性改名（major）**：包名/仓库名 `dsh-session-inspect` → `dsh-session-enhance`，
显示名回到 **「会话增强」**（英文 Session Enhance）。三个组件与工具名不变。

### 为什么改

这个包是「一包三组件」的会话能力合集：会话检视（按 ID 查会话/子代理 + 复制 ID）、会话分享、
失败重试。3.0 按"唯一有使用痕迹的能力"改成了 `dsh-session-inspect` /「会话检视」，
但它是按**组件**命名、丢掉了包整体的定位；用户明确要求名称应是「会话增强」——即按
**包**的用途命名，三个组件都算在内。所以 4.0 用 `dsh-session-enhance` /「会话增强」。

### 变更（结构性）

- 包名/仓库名改为 `dsh-session-enhance`；三个 Loader 行 `id`/`name` 同步改为
  `dsh-session-enhance` / `dsh-session-enhance/share` / `dsh-session-enhance/retry`。
- 分享 RPC 前缀 `/dsh-session-inspect` → `/dsh-session-enhance`；重试通道 `/dsh-turn-retry`
  **刻意保留旧名**。
- 浏览器半模块 id、locale 命名空间、卡片标题（包根「会话增强」/ Session Enhance）同步。
- 分享记录目录改为 `<DSH_HOME>/dsh-session-enhance/`；按 **3.x → 2.x** 顺序只读回退历史
  `shares.json`，首次写入复制到新路径、旧文件原样保留。
- 构建戳 `2026-11-09.3`，`CLIENT_VERSION=1.1.8`。

### 用户要做什么

1. 从 profile 的 `dsh.profile.bundles` 与 `dependencies` 删掉旧包 `dsh-session-inspect`
   （或更旧的 `dsh-session-id`），删除 `profiles/<profile>/plugins/<旧包名>/`；
2. 用新包重新 `dsh plugin add dsh-session-enhance`（或本地目录 link）后 `pnpm install`；
3. 曾停用「失败重试」组件的：补丁层里的 `- id: dsh-session-inspect-retry` 要改成
   `- id: dsh-session-enhance-retry`（本机当前是启用状态，无此 override）；
4. 重启 DSH（client 清单是服务器启动时的快照）。

### 保留兼容（刻意不改）

- 重试 RPC 前缀 `/dsh-turn-retry`；`RETRY_SOURCE_KIND = 'dsh-session-id'`；followup 消息 id
  前缀 `dsh-session-id-retry-`；界面 `data-*` 选择器；`exports` 子路径结构。
- 历史 CHANGELOG 条目（2.x / 3.x 的包名与显示名）保持原样，作为当时的事实记录。

## 1.1.7 — 2026-11-09

### 修「模型不可用/失败之后看不到重试按钮」

**症状（用户实测）**：模型不可用导致一轮失败后，界面只剩红色错误，没有「重试」入口，
所以重试组件被停用。真实日志指纹：11-07 的 4 个错误 turn 都在最后失败后 **≈5.02 秒**
结束（闸门孤儿保护），11-06 可见会话的那次则挂满 **120,009ms** 后结束——即闸门只在
turn 结束**之前**存在，turn 一结束就没有任何重试入口了（切走/后台的会话尤其明显）。

**根因**：recovery（可重试记录）此前只在「用户点停止」时写入；模型失败路径只有闸门，
闸门一旦超时/孤儿保护放行，turn 以 error 收尾，浏览器半再问 `pending` 也只能得到空。

**修复**：

- Host：`turn/end { reason: { kind: 'error' } }` 时也写一条 recovery（TTL 30 分钟）。
  用户之后随时回到该会话、甚至刷新页面，覆盖层都会显示「上一轮失败 —— 点击重试」；
  点击用 `agent.followup()` 驱动新一轮（代价同停止后重试：历史多一条中性消息）。
- 浏览器半：`pending` 的 `recoverable` 从布尔改为对象（携带 `causeKind`），据此显示
  「上一轮失败」或「已停止」；`recheck` 的判空同步修正。
- **等待上限 120 秒 → 60 秒**：现在 turn 结束后仍有 30 分钟兜底入口，缩短原地等待
  不会再丢重试机会，同时消除"失败后界面卡两分钟"的体感。

### 验证

- 单测 **109/109**（新增：error 收尾写 recovery / pending 带 causeKind / 新 turn 清掉旧记录）。
- devkit web 沙箱 `retry-repro`（真实 Chrome + DSH 0.2.2-rc.1，模型走必然失败的未配置路由）：
  真实失败 → 闸门 waiting（`pending:true`）→ 60 秒超时、turn 以 error 结束 → 按钮变为
  「上一轮失败 —— 点击重试」（`pending:false, recoverable:true`）→ 切到新会话再切回，
  按钮仍在 → 点击后 `retry.ok via:followup`，新 turn 启动、续写消息出现。
- 活 profile：junction 指向源码，重启后生效。

## 1.1.6 — 2026-11-09

文档与验证记录更新（无行为变更）：README 的 1.1.5 验证表补上实测证据（单测 107/107；headless 沙箱三行
Loader 行与 session_lookup；web/UI 沙箱 client 半清单、dshTurnRetry=1.1.5、设置页三组件运行中；
活 profile 升级后 /dsh-session-inspect 路由 401、session_lookup 实调通过；重试行按用户设置保持停用）。

## 1.1.5 — 2026-11-09

**破坏性改名（major）**：包名/仓库名 `dsh-session-id` → `dsh-session-inspect`，
显示名「会话增强」→「会话检视」。三个组件与 `session_lookup` / `session_share` 工具名不变。

### 为什么改

按真实使用盘点（2026-11-04 → 11-09，157 个会话日志、47,411 帧、15,291 次 tool/call、
0 解压错误、0 坏行）：

- `session_lookup` **13 次 / 7 个会话**——三个工具能力里唯一有使用痕迹的；
- `session_share` **0 次**，`<DSH_HOME>/dsh-session-id/shares.json` **从未创建**（分享全时间零使用）；
- 失败重试组件被用户单独停用，157 会话里 0 条重试注入消息；
- 「复制 ID → 粘贴 → 问 Agent」闭环：全部 user/message 中没有出现会话 id。

旧名只覆盖三个组件之一，且只描述"拿到 id"这个手段；显示名「会话增强」是零信息量占位词。
新名对齐实际用途：**按 ID 检视会话与它的全部子代理**（复制 ID 是它的入口，附件是分享与重试）。

### 变更（结构性）

- 包名/仓库名改为 `dsh-session-inspect`；三个 Loader 行 `id`/`name` 同步改为
  `dsh-session-inspect` / `dsh-session-inspect/share` / `dsh-session-inspect/retry`。
- 分享 RPC 前缀 `/dsh-session-id` → `/dsh-session-inspect`；重试通道 `/dsh-turn-retry`
  **刻意保留旧名**（并入自 `dsh-turn-retry`，改名零收益、纯回归风险）。
- 浏览器半的模块 id、locale 命名空间、卡片标题/描述、`client.js` 版本戳同步。
- 卡片/组件文案：包根「会话检视 / Session Inspector」，`share/locale/` 与 `retry/locale/`
  仍叫「会话分享」「失败重试」。
- 分享记录目录改为 `<DSH_HOME>/dsh-session-inspect/`；新文件不存在时**只读回退** 2.x 的
  `<DSH_HOME>/dsh-session-id/shares.json`，首次写入把记录复制到新文件、旧文件原样保留
  （回滚到 2.x 仍可读）。本机该文件此前不存在，无迁移数据。
- 构建戳对齐：`BUILD`/`RETRY_BUILD` = `2026-11-09.1`，`CLIENT_VERSION` = `1.1.5`。
  1.1.4 改了重试行为却没有递增构建戳（违反 `lib/build.mjs` 自己的约定，导致"活进程跑的是
  哪一版"只能靠 SHA256 比对），本次一并修正。

### 用户要做什么

1. 从 profile 的 `dsh.profile.bundles` 与 `dependencies` 删除 `dsh-session-id`，
   删除 `profiles/<profile>/plugins/dsh-session-id/`；
2. 用新包重新 `dsh plugin add dsh-session-inspect`（或本地目录 link）后 `pnpm install`；
3. **曾停用「失败重试」组件的**：profile 补丁层里的 `- id: dsh-session-id-retry` 必须改成
   `- id: dsh-session-inspect-retry`，否则新行不会被 override 命中、重试会静默重新启用；
4. 重启 DSH（client 清单是服务器启动时的快照，刷新页面不够）。

### 保留兼容（刻意不改）

- 重试 RPC 前缀 `/dsh-turn-retry`；`RETRY_SOURCE_KIND = 'dsh-session-id'`；followup 消息 id
  前缀 `dsh-session-id-retry-`；界面 `data-*` 选择器；`exports` 子路径结构。

### 顺带修掉的重试问题（接 1.1.4）

- 活 profile 此前一直跑 **1.1.2 拷贝**（1.1.4 的 `agent.followup()` `role:'user'` 修复从未安装），
  本次升级把修复带进实际运行环境；重试组件在活 profile 中被用户停用的状态**尊重原设置**保留
  （新 id 的 `disabled: true` override 同步改写）。
- 诊断要点记在 README「失败重试」与本次提交说明：模型失败闸门在会话不可见时会 5 秒孤儿放行，
  可见时会等待最多 120 秒——两者都是设计取舍，不是本次改名的行为变化。

## 1.1.4 — 2026-11-06

本轮工作在 DSH **0.2.2-rc.1** 的真实 Loader + 真实浏览器里做了完整回归，结果是两层改动，
**别混为一谈**：

1. **适配 0.2.2-rc.1（跟新版组合的行为变化）**：随附组合自 `0.2.1-alpha.1` 起新增了一行
   `time-context`，它把「本轮时间采样」作为一条 `user/message` 注入（文本首行
   `Time sampled while preparing turn N, step M: …`）。本插件的注入过滤表不认识它，于是它出现在
   「最近消息」与分享页里（每条上千字符的框架噪音）。现在**优先按 `data.source.kind` 过滤**
   （`runtime-context` / `skill-catalog` / `time-context`），文本前缀只作为**没有 source 的老日志**兜底。
2. **顺带修掉的潜伏缺陷（0.2.1 时代就已存在，本次真实回归才暴露）**：下面两条**不是 0.2.2 引入的
   回归**，也不是 0.2.2 改了协议 —— 是插件长期违反随附包契约，这一版按 0.2.2 源码的类型与校验对齐。

> 为什么这次才抓到：这两条在「离线单测全绿 + 只点一下按钮」的验证里都看不出来，必须真的跑
> 「停止 → 重试 → 分享」整条链路，且要有真实凭据让重试真的发出去（无凭据时提供方先报缺 key，
> 轮不到 `missing field 'role'` 这一层）。

### 修复（潜伏缺陷 ①：`agent.followup()` 的 user 消息漏 `role`）

`agent.followup(input)` 的声明一直是 `UserMessage`（`{ id, role: 'user', content, source }`，
`@deepseek-ai/dsh-llm/message`；`dsh-session` 的 `MESSAGE_ROLE_BY_TYPE` 校验在 `0.2.1-rc.5` 的
`packages/core/session/src/index.ts` 里就已存在），原实现只给了 `id` / `content` / `source`。
后果有两层：

1. 请求里的这条消息没有 role → 提供方直接 400（实测 sub2api：
   `Failed to deserialize the JSON body … missing field 'role'`），即**「停止后重试」必然失败**，
   界面显示成「模型调用失败」；
2. 它已经落进会话日志 → 该日志在 seed/load 边界被 `dsh-session` 拒绝
   （`seed user/message at index N message must have role "user"`）→ **这条会话此后再也读不出来**：
   `sessionQuery.readSurface()` 与 `readTitleSnapshots()` 走同一条日志校验，于是分享页显示
   「0 条消息」、标题退回「会话分享」，`session_lookup` 里消息与标题同样为空。

修复：消息形状由导出的 `createRetryUserMessage()` 统一构造，单测直接钉住（含 `id` 每次唯一 ——
inbox 按 `message.id` 去重）。

### 修复（潜伏缺陷 ②：标题从来没渲染过）

`sessionQuery.readTitleSnapshots()` 返回的 `SessionTitleObservation.title` 是
**`SessionTitleSnapshot` 对象**（`{ title, messageSeqs, source, eventSeq, updatedAt }`），不是字符串
（`0.2.1-rc.5` 的 `packages/session-query/session-query/src/index.ts` 即如此）。旧代码按
`typeof value.title === 'string'` 读 → **所有标题都被丢掉**：分享页 h1 永远是「会话分享」、
`session_lookup` 永远显示「（尚未生成标题）」。现在按 0.2.2 的形状取 `value.title.title`
（同时容忍已经是字符串的观察）。

### 验证

- 单测：`npm test` → **106/106**（1.1.3 为 101；新增 5 条：标题对象形状、`source.kind` 过滤、
  无 source 日志的前缀兜底、`createRetryUserMessage` 形状与 id 唯一性、停止后重试的 followup 载荷断言）。
- devkit **web 沙箱** `uib-ui`（web 模板 + headless Chrome；沙箱 `DSH_HOME` 内放真实凭据 store，
  真跑 sub2api/deepseek-flash）：
  - 三个 client 半都进页面清单（`dsh-session-id@1.1.4 is loaded`），**控制台 0 错误**；
  - 「复制会话 ID」→ toast「会话 ID 已复制」（`aria-label="复制会话 ID"` 的 title 即会话 id）；
  - 「分享会话」→ 创建链接 → `GET /share/<token>` 返回 200，页面渲染**标题 + 消息**；
  - 「停止生成」→ 覆盖层按钮 `重试 — 已停止 —— 点击重试` → 点击后 turn 3 正常完成（800 字回答），
    修复前这次重试会被提供方 400 拒掉并显示「模型调用失败」；
  - 修完后重跑「停止 → 重试 → 分享」：分享页标题「地球到月球的平均距离」、5 条消息、
    `time-context` 噪音消失。
- 复现与定位用的原始证据（修复前）：分享页 `0 条消息`；会话日志里
  `user/message seq=36 {"content":[…],"source":{"kind":"user"}}`——**没有 `role` 键**。

## 1.1.2 — 2026-10-28

修「停止后重试」会**弄崩官方消息队列 dock** 的问题（界面报 `slot entry crashed in
'conversation.input.dock'`）。

### 修复

- **`agent.followup()` 的 input 改成完整的 inbox 消息结构**。它会被
  `agent-loop` 原样塞进 `inbox["next-turn"]`（`followup(input) { this.send(input, "next-turn", true) }`），
  而官方的队列 dock（`dsh-client-conversation` 的 `QueueDock`）会把它当"排队中的一条消息"
  渲染，读 `row.id` / `row.content[].text` / `row.source.kind`。原来只传
  `{ content, source: { kind: 'dsh-session-id' } }`：
  - 缺 `id` → inbox 投影按 `message.id` 去重时会拿到 undefined；
  - `source.kind` 不是 `user` → 队列 dock 走非用户分支，读 `source.text` 时崩
    （`Cannot read properties of null (reading 'text')`）。
  现在传 `{ id: <uuid>, content: [...], source: { kind: 'user' } }`，并把
  `source.kind` 统一为 `user`（followup 的语义本来就是"排一条用户消息"）。
- 新增导出 `createRetryMessageId()`（`node:crypto` 的 `randomUUID`），生产唯一消息 id。
- `RETRY_SOURCE_KIND` 保留导出但不再用于 followup（旧的会话记录仍能对上号）。

### 已验证

真机 UI 沙箱矩阵（`model-overlay` 里的 `fake-unreachable` 供应商制造真实
`MISSING_CREDENTIAL` 失败）：

| 场景 | 结果 |
|---|---|
| 模型失败 | 按钮 `waiting`「模型调用失败 —— 点击重试」 |
| 点击重试（闸门） | `user-retry via:"gate"` + `gate-closed reason:"retry"`，原地重跑 |
| 用户停止 | 按钮变「已停止 —— 点击重试」+ `stop-recorded` |
| 停止后重试 | `user-retry via:"followup" outcome:true`，新 turn 启动，**控制台 0 错误** |
| 三行全开 | `[data-turn-retry="hidden"]`；分享/复制按钮都在 |
| 停用 retry 行 | `[data-turn-retry="disabled"]`，无按钮，通道 405 |
| 停用 share 行 | `[data-session-share="disabled"]`，标题栏只剩复制按钮 |
| 停用第一行 | client 半不进页面清单，三块 UI 全部消失 |
| 分享端到端 | 创建 → 公开页 200（CSP 在）→ `?download=1` 返回 attachment → 两段式停止 → 撤销后 404 |

## 1.1.1 — 2026-10-28

修 1.1.0 的组件边界漏洞：**停用「会话分享」或「失败重试」组件后，浏览器半的对应 UI 仍然在。**

### 修复

- **浏览器半新增组件能力探测**。浏览器半是包级一份（`dsh.client` 不能按行拆），只要
  第一行还在它就一定被加载；而 Host 侧的分享/重试是两条独立的 Loader 行，停用后它们
  注册的 RPC 前缀路由不再存在，请求会落到 SPA fallback —— 于是按钮还挂着、点了永远失败。
  现在 client 启动时各发一次探测请求，按 HTTP 状态判定：
  - `200` = 组件在（缺参数的业务信封也是 200）；
  - `405` = 已停用（SPA fallback）；
  - 其它状态与网络异常一律**乐观保留** UI（宁可多一个按钮，也不撤掉正在工作的按钮）。
  探测不阻塞注册、最多退避重试 3 次（400/800/1200ms）。
  - 停用「会话分享」→ 标题栏分享按钮换成隐藏占位 `data-session-share="disabled"`；
  - 停用「失败重试」→ 覆盖层换成隐藏占位 `data-turn-retry="disabled"`。
- `retryHalf` 导出 `RPC_CHANNEL`，探测复用同一个通道名常量（避免字符串写两遍）。
- 两个 UI 贡献的 `inject()` 新增 `hooks: { capability }`。

### 已验证

- 单测 101/101；`node --check client.js` 通过。
- UI 沙箱（tarball 安装）：
  - 三行启用：占位是 `[data-turn-retry="hidden"]`；`diag` 端点返回
    `hasLiveClient=true`、`waitMs=120000`（闸门条件正常，按钮该出现时会出现）；
  - 在 profile patch 里写 `- id: dsh-session-id-retry` + `disabled: true` 并重启：
    修复前同一场景下 `[data-turn-retry="hidden"]`、重试样式表与加载标记**全部还在**
    （复现 bug）；修复后返回 `[data-turn-retry="disabled"]`，按钮不再渲染。

## 1.1.0 — 2026-10-28

**结构性变更**：「一个插件三件事」拆成**三个可单独启停的组件**（三个 Loader 行）。

### 为什么

界面上每个 Loader 行就是一个「组件」，带独立开关。1.x 只有一行，用户只能整体启用/停用
「会话增强」，没法"只留复制 ID、关掉分享和重试"。拆开后「设置 → 插件 → 会话增强 →
包含的组件」显示 **3 个组件**，每个都能单独停用。

### 变更（结构性）

- `cordis.patch.yml` 由 insert 一行改为 **三行**：

  | 行 id | Loader name | 组件 |
  |---|---|---|
  | `dsh-session-id` | `dsh-session-id` | 会话增强（= 会话 ID + 浏览器半） |
  | `dsh-session-id-share` | `dsh-session-id/share` | 会话分享 |
  | `dsh-session-id-retry` | `dsh-session-id/retry` | 失败重试 |

- `index.js` 只保留会话 ID 组件的 Host 半（`session_lookup`）；分享与重试分别搬到
  `share/index.js`、`retry/index.js`。
- `lib/tools.mjs` 拆成 `lib/tools/{lookup,share,schema}.mjs`；`buildTools()` 保留为
  兼容门面（仍一次返回两个工具，行为与 1.x 一致，离线单测零改动）。
- 新增 `lib/build.mjs`：三个组件共用的构建戳。
- 新增 `share/locale/`、`retry/locale/` 与对应 `exports`：组件行的标题/描述来自
  **各自子路径**的 locale——`dsh-app-boot` 的 `readPluginMeta()` 对子路径 specifier
  **不读** `package.json`，只读 `<specifier>/locale/en.json`。
- `exports` 新增 `./share`、`./retry`、`./share/locale/*.json`、`./retry/locale/*.json`、
  `./share/icon`、`./retry/icon`。

### 注意（升级要知道的）

- **浏览器半仍是包级一份**，只能挂在**精确包名**那一行：`dsh-client-modules` 的
  `locatePkgJson()` 对子路径 specifier 直接返回 `undefined`。所以三块界面都挂在第一行
  `dsh-session-id` 上，并因此：
  - 停用「会话分享」→ 分享按钮仍在，点击提示「当前部署没有提供分享服务」；
  - 停用「失败重试」→ 重试覆盖层因 `pending` 调不通而保持隐藏；
  - 停用第一行「会话增强」→ 三块界面一起消失（client 半随该行卸载）。
- 第一行的组件显示名是「会话增强」（与卡片同名），因为它的标题只能来自包根 `locale/`；
  另外两行才叫「会话分享」「失败重试」。
- 从 1.x 升级：`dsh plugin add` 后 patch 自动变三行。旧的 `dsh-turn-retry` 仍需卸载，
  否则会出现两个重试按钮。

### 已验证

- 离线单测 **101/101**（原 97 + 新增 4：三入口形状与 name、各入口注册物、分享存储路径）。
- headless 沙箱真实 Loader：`session_lookup` 与 `session_share` 均可调用（三行都加载成功）。
- UI 沙箱（tarball 安装，非 link）：`dsh-session-id@1.1.0 is loaded: its client half is in
  the page's manifest`；「包含的组件 **共 3 个 · 3 运行中**」，三行标题/描述分别来自包根、
  `share/locale/`、`retry/locale/`；重试覆盖层占位 `[data-turn-retry]` 存在（第三块 UI 注册成功）。
- 拆分经过一次真实返工：最初三行都写成子路径，UI 沙箱直接报 "client half is absent from the
  page's manifest"——这就是上面「精确包名」那条约束的来源。

## 1.0.3 — 2026-10-27

### 变更

- **插件图标改为手绘 SVG，对齐 dsh 官方插件图标的矢量语言**（36×36、透明底、官方蓝色渐变、
  同一描边与留白）：`icon` 与 `files` 里的 `icon.png` 改回 `icon.svg`，旧 PNG 删除；不涉及任何代码逻辑。

## 1.0.2 — 2026-10-27

### 变更

- **插件图标换成 gpt-image-2.5 生成的 PNG 图标**（256×256，圆角透明）：`icon` 与 `files` 里的
  `icon.svg` 改为 `icon.png`，旧 SVG 删除；不涉及任何代码逻辑。

## 1.0.1 — 2026-10-26

修「点击重试按钮没有生效」。

### 修复

- **失败不再静默**：以前点击重试后，只要 Host 返回失败（或传输层报错），浏览器半就只是把
  按钮藏起来 —— 用户看到的是「按钮消失、什么都没发生」。现在按钮进入明确的失败态
  （`data-turn-retry="failed"`），`title` / `aria-label` 里显示错误码（`NOT_WAITING` /
  `NO_LIVE_AGENT` / `FOLLOWUP_FAILED` …），3 秒后自动隐藏。
- **等待期间定期复查**：以前进入「可重试」状态后前端不再问 Host，而 Host 的闸门有
  120 秒等待上限（超时即删除记录）—— 上限过后按钮仍挂在界面上，点击必然无效。现在
  等待期间每 8 秒复查一次，Host 没有闸门就立即收起按钮（上限 20 次 / 160 秒）。
- **Host 侧 `retry` 端点新增兜底路径**：闸门已超时或被清掉、但用户仍然点了重试时，
  不再直接返回 `NOT_WAITING`，而是用 `agent.followup()` 驱动一次新的 turn（按钮只会
  在「失败挂起」或「停止后可重试」两种状态出现，这两种状态下这一轮都已结束，这是唯一
  还能真的重试的路径）；失败时把真实原因透出给界面，而不是吞掉。

### 已验证

- 离线单测 **97/97**（原 95 + 新增 2：闸门已不在时 followup 兜底成功 / 兜底失败透出
  `NO_LIVE_AGENT`）。
- 说明：重试本身的「原地重发」语义没有变（`{ kind: 'retry' }` 交回 agent-loop）；兜底
  路径只在前端状态与 Host 状态不同步时触发。

## 1.0.0 — 2026-10-26

**合并插件**：「失败重试」（原 `dsh-turn-retry`）并入「会话增强」，一个插件三个组件。

### 变更（结构性）

- **新增组件「失败重试」**：模型调用失败（自动重试耗尽）或用户点停止后，composer 右下角
  官方按钮变成圆形「重试」图标；点击后失败路径在**同一 turn/step 原地重新调用模型**
  （不追加用户消息），停止路径用 `agent.followup()` 驱动新一轮。
  - Host 半：`lib/retry/{host,gate,recovery,rpc,diagnostics}.mjs`；
  - 浏览器半：`conversation.input.overlay` 槽位上的 34×34 覆盖层（IIFE 隔离作用域并入
    `client.js`）；
  - 闸门语义保留：先 `await next()` 问下游自动重试、放弃时不调 `next()`、120 秒等待上限、
    5 秒孤儿保护、非 root Agent / 无活跃客户端 / 已 abort 都不挂起；
  - 重试 RPC 通道保留旧名 `/dsh-turn-retry`（仅插件内部，避免无谓回归）。
- **`dsh-turn-retry` 插件已删除**：本地目录、profile 行与 GitHub 仓库都不再存在。
  升级本插件前请先卸载旧的 `dsh-turn-retry`（`dsh plugin remove dsh-turn-retry`），
  否则会出现两个重试按钮。
- 插件描述/显示名/locale 更新为三组件（会话 ID、会话分享、失败重试）。

### 已验证

- 离线单测 **95/95**：原 47（会话/分享）+ 并入的 48（闸门状态机含孤儿保护、恢复记录 TTL、
  RPC 信封与两条重试路径、`installTurnRetry` mock-ctx 集成）。
- headless 真实 Loader：会话查询/分享失败降级仍通过；重试闸门在无活跃客户端时 fail-closed。
- UI 沙箱真实浏览器：标题栏分享/复制按钮 + 分享对话框全流程仍通过；重试覆盖层在无失败态时
  为 `[data-turn-retry="hidden"]` 隐藏占位（证明第三个组件注册成功），composer 正常。

## 0.1.0 — 2026-10-26

会话增强。

### 新增

- **会话分享**（参考 DeepSeek 网页版的会话分享）：
  - 浏览器半：标题栏新增「分享会话」按钮（复制按钮左侧），对话框内可创建链接、复制、
    打开、下载单文件 HTML、两段式停止分享；
  - Host 半：免登录只读路由 `GET /share/<token>`——24 字节随机 token、每次请求现读
    会话日志（撤销即 404）、严格 CSP、页面不含会话 id / cwd / token / 工具参数；
    `?download=1` 存成单文件 HTML 直接发给别人；
  - 认证 RPC 通道 `/dsh-session-id`（`connection.admit` 校验）：`share.status` /
    `share.create` / `share.revoke`；
  - 新工具 `session_share`（create / status / revoke / list）：让 Agent 在用户明确要求
    时也能分享；描述里写明"只在用户明确要求时调用"；
  - 分享记录存 `<DSH_HOME>/dsh-session-id/shares.json`，只存
    `{ sessionId, createdAt, includeDescendants }`，不存会话内容。
- **插件显示名改为「会话增强」**（`meta.title` 与 locale）。包名 / 仓库名保留
  `dsh-session-id`，避免已有安装路径与链接失效。

### 修复（真实回归暴露）

- `share.create` 在拿不到分享地址时先写记录再报错，会留下打不开的孤儿分享；现在先校验
  origin 与会话存在性，再落盘。
- `shares.json` 带 UTF-8 BOM（Windows 编辑器 / `Set-Content` 常见）时被当作损坏文件，
  导致分享功能整体拒绝写入；现在读取时容忍 BOM。

### 已验证

- 离线单测 47/47：新增分享存储（幂等/撤销/持久化/损坏文件/BOM）、HTML 转义、分享视图、
  `session_share` 全流程、`presentShare` 拼 URL、公开路由 token 解析。
- headless 真实 Loader：`session_share` 在无 web server 的部署里返回结构化失败（不崩）；
  `session_lookup` 与真实子代理发现仍通过。
- web 沙箱真实 HTTP 端到端：`share.create` → 公开页 200（约 4.5 KB，含消息与只读徽标）→
  下载返回 `attachment` 文件名 → 未知 token 404 → `POST` 405 → 撤销后再访问 404；
  CSP 头存在。
- UI 沙箱真实浏览器（沙箱 Web GUI + 无头 Chrome，真实鼠标事件）：分享按钮 28×28 位于复制
  按钮左侧 → 打开「分享会话」对话框 → 「创建分享链接」得到真实链接（origin + `/share/` +
  32 位 token）→ 「复制链接」toast「链接已复制」→ 两段式「停止分享 / 确认停止分享」→ 回到
  未分享态并 toast「已停止分享」；分享期间 `fetch(url)` 返回 200（标题「会话分享」），撤销后
  同一 url 返回 404；全程控制台 0 错误。
- **说明**：分享页 HTML 里若出现会话 id，是消息正文本身包含它（用户/助手在对话里写了 id），
  不是模板渲染泄漏；`cwd`、token、工具参数均不进入页面。
- 已知限制（写进 README）：分享页需要部署可被访问（DSH 默认只监听 `127.0.0.1`；局域网用
  `--host`，公网需反代/内网穿透/`--public-url`）；离线分享用「下载 HTML」；暂无口令与有效期。

## 0.0.2 — 2026-10-25

### 变更

- **撤回** 0.0.1 的「提交作者邮箱改用 GitHub noreply 地址」做法：开源不改变作者身份，
  真实提交邮箱本来就在账号公开 profile 上，脱敏属于多此一举。仓库历史已重写——全部提交的
  author/committer 邮箱恢复为当时的真实邮箱（作者名与提交日期不变，文件树零变化；该地址已从
  本仓库历史与本文档中移除），并强推 `main`；本地 `user.email` 也不再覆盖为 noreply。
- 纯提交元数据/文档改动，无代码行为变化。

## 0.0.1 — 2026-10-22

开源（MIT）。

### 变更

- 许可证：`UNLICENSED` → `MIT`，补 `LICENSE` 文件，仓库转为公开。
- 公开前脱敏：移除 README 里的本机绝对路径与开发工具名；移除测试辅助文件里对内部
  开发工具/文档的引用；提交作者邮箱使用 GitHub noreply 地址。
- 无代码行为变化。

## 0.1.0 — 2026-10-22

首个版本。

### 新增

- **浏览器半**：会话标题栏 `conversation.session.header.utilities` 槽位新增「复制会话 ID」
  按钮（`order: -10`，落在「⋯」左边）。点击写入剪贴板并弹 toast；`navigator.clipboard`
  被拒时降级到 `document.execCommand('copy')`，两条都失败才提示失败。中英文词典齐备。
- **Host 半**：新工具 `session_lookup`，按会话 id 返回标题、工作区、预设、父级链、
  全部子代理（父在前、带 depth / parentId）、最近消息与继承事件数。省略 `sessionId`
  时查当前会话；失败（找不到 / 缺服务 / 空 id）与成功返回同一形状，均通过自身 output
  schema 校验。
- 零 npm 依赖、无 Config、无设置页；`cordis.patch.yml` 在根作用域 insert，任何模式
  都可用。

### 已验证

- 离线单测 28/28：严格 JSON-Schema 子集、`required` 覆盖全部 `properties`、返回值按
  自身 schema 校验、消息角色过滤、血缘拍平、失败分支形状。
- headless 沙箱（真实 Loader）：
  - `session_lookup`（无参数）识别当前会话、标题缺失、无子代理；不存在 id 返回可读失败；
  - 用 `subagent` 真的派生一个子代理后，无参数调用在 `subagents` 里发现它（depth 1），
    再用子代理 id 反查得到 `role=subagent`、`parentSessionId` 指向父会话、祖先链正确。
- 首轮 headless 回归暴露两个真实问题并已修复：一是消息里混入 2700+ 字符的 system 指令，
  二是每轮注入的 runtime context / system-reminder 以 user 角色占满列表。现在按角色与
  注入前缀双重过滤，实测「4 条消息里 3 条噪音」降为只留真实用户消息。
- UI 沙箱（web template，真实非 blank 会话）：
  - 插件客户端半进入页面清单（notes 原文 `client half is in the page's manifest`），
    控制台 0 条错误；
  - 按钮真实渲染：`<BUTTON>` 28×28、可见，位于「⋯」左侧；
  - 真实鼠标点击后 toast「会话 ID 已复制」出现并位于标题栏下方中央；
  - 失败路径：强制 `navigator.clipboard.writeText` reject 且 `document.execCommand('copy')`
    返回 false 后点击，toast 显示「复制失败，无法写入剪贴板」；
  - 两条路径的截图均已目视确认（标题栏按钮位置 + 成功 toast）。
