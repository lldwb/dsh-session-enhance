# 2.4.2 复盘：DSH 0.4.0-rc.1 压缩契约迁移、去重与真实 Loader 验收

本轮目标是适配 DSH 0.4.0-rc.1。它移除/改写了多个插件依赖的事件与压缩契约，最危险的不是“插件加载失败”，而是插件仍能加载却**重复实现了官方已经接管的能力**，或在真实摘要请求上因字段/解析假设静默失败。下面按“现象 → 根因 → 正确做法 → 反例/检查表”记录，供后续版本与新插件复用。

## 1. 事件迁移不是机械改名：先确认官方已接管什么

- **现象**：`agent/request-error` 在 rc.1 已被移除，改由 `agent/request-finish` 暴露每次请求的 `reason`（`error`/`aborted`/`completed` 等）；同时官方 `compaction-basic` 已在 `agent/request-finish` 上处理规范 `CONTEXT_WINDOW_EXCEEDED`、降额 `max-tokens` 截断、`maxOverflowRetries`（默认 1），并在压力路径内置 `maxPressureFailures`（默认 3）。`llm-retry` 的 `always` 模式也会先询问下游恢复决定。旧插件若只把监听事件改名，就会与官方争抢同一失败、重复压缩或漏掉 abort 语义。
- **根因**：把事件名变化当成机械替换，没有同时对照 target 源码确认官方新内置的能力边界；旧实现对 `llm/retry` 的绕行补偿在新协议下反而会干扰官方恢复。
- **正确做法**：
  - 删除插件的 `agent/request-error` 监听、`session/event` 的 `llm/retry` 绕行、`pendingOverflowTimers`、重入错误计数与旧 `overflowCompactions`；规范溢出完整交给官方，只在诊断里记录委托计数（`overflowDelegated`）。
  - 仅保留**真实缺口**的瘦身兜底：当适配器把明确超限文案（如 `Input too long: model limit N tokens, requested M tokens`）误分类成非规范 code（`INVALID_REQUEST` 等）时，官方按 code 不处理，本插件才在 `agent/request-finish` 上以 `prepend` 介入。顺序必须是先调用 `next()` 尊重下游；只对 `reason.kind === 'error'`、信号未中止、非规范 code 且文案命中的失败调用 `compactIfNeeded('context-overflow')`；仅当表层 `replaceGeneration` 前进后返回 `{ kind: 'retry' }`（每 agent 一次，成功/空闲重置）；其余全部 `next()`。
- **反例**：仅把 `agent/request-error` 改名为 `agent/request-finish`，继续对规范 `CONTEXT_WINDOW_EXCEEDED` 做自己的重试与熔断；在监听里未经 `next()` 就抢答；用户 abort 后补记超时/重试；把“删监听”误做成“加一个更早的重复监听”。

## 2. 压缩阈值/默认值/检查点是官方契约，必须从 target 源码重取

- **现象**：rc.1 官方默认改为 `thresholdRatio 0.9`、`headroomTokens 32768`，触发阈值 `floor(min(W × ratio, W − headroomTokens))`（不再扣输出预留），`retainTail` 默认 `false`，检查点引用近期对话（`quoteRatio 0.16`/`quoteTokens 32768`、`<recent-messages>`）。插件旧代码沿用减输出预留的公式和 65536 headroom；e2e 配置里 `retainRatio` 没有 `retainTail: true` 在 rc.1 不生效，且小 headroom 可能触发 `minSummaryTokens` 校验。
- **根因**：把官方算法/默认值手抄进插件当常量，升级时不逐行对照 target 源码与 README，只改版本号。
- **正确做法**：按 target 源码重写 `pressureBudget = contextWindow − headroomTokens`、`threshold = floor(min(contextWindow × ratio, pressureBudget))`；优先读取该 agent 引擎已解析的 `config.headroomTokens`；删除已废弃的 65536 headroom / `DEFAULT_MAX_OVERFLOW_RETRIES`。插件自己的 `pruneRatio 0.6` / `compactRatio 0.8` 若保留必须在代码与 README 明确是**显式覆盖**（官方默认 0.9），不能宣称与官方一致。`summaryReserveFor` 只留给分块预算/诊断，不再参与阈值。e2e 补丁改成 rc.1 合法键（如 `retainTail: true`、`retainRatio: 0.1`、`minSummaryTokens: 1024`）。
- **反例**：只改测试断言让旧公式“通过”；把 `DEFAULT_HEADROOM_TOKENS` 改名但保留旧减预留公式；在 README 写“与官方一致”却暗中覆盖默认比例。

## 3. 真实 Loader 暴露的两处“单测看不见”的 rc.1 兼容细节

- **现象 A（`inputTokens` 缺失）**：官方 `summarizeWithLlm` 现在需要 `input.inputTokens` 计算摘要输出上限。插件分块总摘要传入的精简输入没带该字段，导致 `maxTokens = NaN`，`compaction/summary` 被 Session 以 `carries non-JSON-serializable data` 拒绝；单测（用假 summarizer）全绿。修复：新增 `withInputTokens`，缺失/非法时用本地估算补齐，保留官方原始估值；测试断言接收输入含有限数值。
- **现象 B（检查点标签内联）**：rc.1 默认 `retainTail:false` 会在摘要后附成块 `<recent-messages>`（`quoteBeforeSummary` 时放前），而检查点前导语还会**内联提到** `<compacted-summary>` / `<recent-messages>` 字样。旧解析按首次出现标签定位，会把前导语/说明当摘要或泄漏近期消息。修复：`checkpointTextOf` 先剥成块的 `<recent-messages>`，再从最后一个 closing tag 往前找真正 opening tag；补摘要前/后两种用例。
- **现象 C（摘要 reasoning effort）**：官方单次摘要把当前路由的 `reasoningEffort` 原样复制给同路由压缩请求；插件配置显式档位（默认 `low`）时要覆盖这种“与路由完全一致的复制值”，配置 `inherit` 时保留路由值，调用方显式传入的非复制值不覆盖。
- **根因**：mock summarizer 与合成检查点绕过了真实摘要请求/真实 Session 序列化；把标签文本出现当成结构位置。
- **正确做法**：凡是“官方对象字段参与计算/序列化”或“协议文本含固定标签”的改动，必须在目标版本真实 Loader + mock provider 上跑一次端到端（规范溢出、误分类兜底、`retryPolicy.mode=always`、quote 检查点）；解析结构化文本按最后闭合标签/框定位置，不按首次字符串出现。

## 4. 保留独特能力，不要为了“对齐”删掉真正的差异价值

- 官方明确“摘要请求只会缩短，不会拆分”。本插件的分块摘要、摘要调用暂时性上游失败重试、手动压缩超时与冷却、摘要输入瘦身与 effort、`session_grep`（官方 `session_search` 仍受工作区授权限制）都保留。
- 反例：以“去重”为名把分块摘要删掉，导致贴近窗口的大会话仍按构造必然摘要超窗；或者把官方已经接管的规范溢出恢复继续留在自己代码里。

## 5. 下一轮适配检查表

1. 同步目标 tag（`sync-dsh-repo`），读全部升级指南与 release notes，跑 catalog diff；逐条回 target 源码确认，不凭 memory。
2. 列出插件里所有手抄的官方契约（默认值/公式/标签/事件名/字段名/行/槽位/存储 schema）；删除旧版本分支与死事件。
3. 对每个“官方可能已覆盖”的能力，先用真实 Loader 验证官方是否接管；接管则删插件重复监听/状态/熔断，只留经证据证明的窄兜底。
4. 真实 Loader（目标版本 + 隔离 DSH_HOME）至少覆盖：规范溢出、非规范溢出、abort、`always` 重试策略、默认与 `quote*` 检查点、分块摘要、工具表与诊断计数；记录真实错误原文与工具表，不用模型自述。
5. 更新 e2e mock/补丁、README（只描述当前版本）、CHANGELOG（含验证与未验证边界）、测试（含“旧事件不再注册”的静态断言）与文档契约；跑全量测试、e2e selftest、release `--remote --github`。
6. 收尾把可迁移规则写回 `dsh-plugin-devkit` 的规范/技能参考与门禁（本轮：rc.1 教训 17、升级参考 §14、`plugins.item` 静态门禁），不要只留在本文件或会话里。
