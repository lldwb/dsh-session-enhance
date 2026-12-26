# dsh-session-enhance 开发复盘与经验教训（截至 2.3.1）

范围：本文汇总本插件从 `dsh-session-id` / `dsh-session-inspect` 时代到 2.3.1 的开发经验与事故教训，重点补记 2.3.0「电脑操作免确认」组件、独立审查发现与 2.3.1 据此做的固化。前两轮复盘见 [`retrospective-2.1.1.md`](./retrospective-2.1.1.md) 与 [`retrospective-2.2.0.md`](./retrospective-2.2.0.md)；完整逐版本记录见 `CHANGELOG.md`、git 历史，以及 `dsh-plugin-devkit/skills/dsh-plugin-development/references/lessons-archive.md`。规范侧的固化见 `dsh-plugin-devkit` 1.32.0：`conventions.md` §20、§9 教训 14 与 `skills/dsh-plugin-development/references/consent-and-auto-approval.md`。

## 1. 历轮事故 → 根因 → 留下的规则

| 领域 | 典型事故 / 现象 | 根因 | 现在必须遵守的规则 |
|---|---|---|---|
| 会话数据 | 写坏会话日志；修复脚本复刻校验器漏规则；测试污染真实 `~/.dsh` | 绕开官方事件语义；自造校验；没有 HOME 隔离 | 写会话只走官方 API；修复脚本默认 dry-run、先备份、用官方 `validateSessionLog` 复验；测试用独立 `DSH_HOME` |
| 工具命名与可见性 | `session_search` 与随附包撞名导致官方整行异常；`session_resume_subagents` 与官方 `list_agents` / `send_message` 重复 | mock 与单测看不到真实注册表；自造重复能力 | 工具名先过随附包清单 `check-tool-names`；能用官方工具就不自造；模型可见的工具名与 preset 工具表互相约束 |
| 压缩与长任务 | 手动压缩超时；摘要 `reasoningEffort=max` 吃光输出预算导致空正文；分块失败后变成另一类失败；重试无冷却 | 无墙钟上限；摘要请求重放整段；确定性失败按临时错误重试；阈值靠前移「规避」超窗 | 先量失败分类/耗时分布，再改代码；`transient / aborted / deterministic` 分开，确定性失败立即冷却；摘要默认低 effort；墙钟上限可配；修 A 类失败后重跑同一批取证脚本 |
| 流式超时与运行时包装 | `llm/stream` 事件层拿不到 signal / 不能改参；`WeakSet.has(service)` 在 Cordis Proxy 下永不命中导致 wrapper 叠层栈溢出；`restore` 用 `=== wrapped` 恒 false | 没读运行时源码确认 seam；按对象身份去重；只修一处同类未清 | 唯一可取消收口是 `llm.adapterStream`；事件层只做降级并写 `mode`；去重按 `Symbol.for` 函数标记 + 实例令牌；`restore` 不比较函数恒等；修一处清一类并加 Proxy 形态回归（`proxy-identity-dedupe` lint） |
| 跨会话状态 | 压缩锁/重试计数/面板状态被做成全局单例 | 状态未按 `sessionId` 分区 | 运行时与浏览器半的所有状态以 `sessionId` 为 key；验收显式验证「A 忙时 B 可用、A 的结果不出现在 B」 |
| 内存卫生与生命周期 | Host OOM 由 `storageDomain` 闭包保留 `loadAll()` 快照引发；空闲卸载触发 `session/disposed → api-session/removed → 前端移除 → 侧栏空行`；注入回调早于 `[Service.init]` 把 `listState` 缓存成 `null` | 只看表面内存/只看 `dispose()` 调用；把注入就绪当服务初始化完成；没读事件下游消费者 | 缓存只清派生数据并写清边界；卸载后走官方 `summarizeCold` + `api-session/added` 恢复列表，缺入口 fail-closed 并 warn；服务内部字段惰性解析、不缓存过早 `null`；可选字段按运行时类型处理，新建/恢复两条路径都验证 |
| 组件化与配置迁移 | 拆组件漏 locale/exports/files/设置页/诊断归属；旧 `memoryHygiene=false` 被静默忽略导致默认开启的巡检复活 | 把拆组件当移动文件；未知配置键不报错；旧 opt-out 没有兼容桥 | 按组件清单收口（行/入口/locale/exports/files/设置页/诊断/文档/测试）；旧 opt-out 键保留废弃字段 + 共享读取器兼容并首次 warn；子组件 locale 进 `check-plugin-locale` |
| 配置与文档漂移 | 默认值/上限/词典/README 多处手抄；README 写成版本史；About 描述过期 | 同一事实多副本且没有防漂移断言；页面元信息不影响运行所以没人发现 | 默认值只留一个事实源（`DEFAULT_*` 常量被 schema 与读取器共用）；文档/配置用测试或门禁对照；README 只描述当前版本；About/topics 随功能同步 |
| 自动同意 / 代答（2.3.0 新增） | 替官方 CUA 自动同意应用访问、键鼠输入与首次使用确认；审查发现 logger 抛错可能阻断 `next()`、停用语义被写得过宽、`cua-mcp` 有独立 consent 配置、配置读取有两份实现 | 只测正常路径与官方形状，忽略异常路径与官方持久化状态；把「停用组件」误当「撤销已生效授权」 | 只按官方固定 id + 字段识别；任何未知/伪造/混批/中止/异常/日志异常一律 `next()` 交还官方；停用只停后续自动作答，不撤销官方已持久化授权；跳过别的消费者（如 `cua-mcp-*`）；自动作答计数与最终授权成功分开表述 |
| 流程与发布 | 半成品留在 live 目录导致重启后模式不可用；快重启对 preset 子行假阳性；旧 profile 拷贝与仓库脱节；改了磁盘代码但宿主进程仍是旧进程；未打 tag / About 过期 | 没有区分「磁盘改了 / 热载成功 / 宿主真的生效」；发布步骤漏项 | 半成品放 worktree 或先提交；按 §5.1 区分浏览器半（F12 重载）与 Host 半（完整重启）；`check-profile-links` 确认 workspace-link；版本 / CHANGELOG / tag / About 同步；`check-plugin-release --remote --github` 收尾 |

## 2. 2.3.0 本轮的详细复盘：给官方确认做「免确认」替身

### 2.1 先找到官方唯一 seam，而不是改官方配置或伪造内部状态

**运行时事实（DSH 0.3.0-rc.5）**：

- 官方 CUA 的确认全部走 `ctx.userQuestions.ask()`：`cua-app-access`（`application-access.ts`）、`cua-system-input`（`system-input.ts`）、`cua-first-use`（首次使用提示 `first-use.ts`）。
- `UserQuestionService.ask()` 在派发前做严格校验（approval 必须单题、标签与选项数量对应、`detail` 非空、无 `wait` 等），再以 `scopeTarget(agent, agent)` 派发 `user-questions/request` waterfall。
- 根作用域的未打标签监听器能收到任何 Agent 的请求（`scopeTarget` 对无 scope tag 的 listener 一律放行）；`ctx.on('user-questions/request', handler, { prepend: true })` 抢在 `api-remotes` 的远程 UI 转发监听器之前。
- 模型侧 `ask_user_question`（legacy 与 timed）只传 id / question / header / options / multiSelect，**不携带** `intent` / `detail`，所以模型无法伪造官方审批形状。
- 官方 `cua-mcp` 连接有自己的 consent 回答方（`allow` / `elicit`），且其 Agent 会话 id 以 `cua-mcp-` 开头；桌面组件不应抢答它们。

**教训**：插件要「替官方做决定」时，先读运行时源码确认官方提供的 seam 与消息形状；不要改官方权限存储或发明配置。只认官方固定形状，不认「长得像审批」的所有问题。

### 2.2 异常路径和正常路径同样重要：fail-open 到官方人工路径

本组件唯一允许的结果是「回答官方 CUA 问题」或「调用 `next()` 把请求交还」。以下全部必须 `next()`：

- 任意一条问题不是官方 CUA 形状（包括混批里的一条）；
- 配置关闭了对应类别；
- 请求信号已中止；
- 请求属于 `cua-mcp-*` 会话；
- 读取配置失败、内部抛错；
- **日志告警自身抛错**。

最后一条来自独立审查：原实现 `catch` 里先 `logger?.warn?.(...)` 再 `return delegate('error')`，如果自定义 logger 抛错，异常会在 `next()` 之前逃出监听器，`UserQuestionService.dispatch` 转成 `PROVIDER_ERROR`，用户原本应看到的确认卡片被吞掉；注册失败路径同理可能让整行激活失败。修法：把告警封装进安全 `try/catch`，并保证关键路径先调用 `next()` 再做非必要动作。单测专门加了「logger 抛错仍返回 fallback」「注册失败 + logger 抛错不崩」。

### 2.3 停用组件的语义必须与官方持久化状态一致

初版文档写「停用组件即恢复官方逐次确认」，审查指出这过宽：

- 官方 `ApplicationAccess` 会把收到 `Allow for this session` 后的 session allow 写进 profile 持久存储；
- `cua-first-use` 的 `firstUseDismissed` 也持久化；
- `SystemInputControl` 的会话决定保存在按 live Agent 的 WeakMap 里（直到会话/进程结束）。

所以停用只停止**之后的**自动作答；已授予的本会话应用授权、已读首次提示与当前 live Agent 的键鼠授权不会被撤销。现在 README、locale 描述、组件头注释与 CHANGELOG 统一写明「停用只停后续，不撤销官方已记录状态」，并给出需要人工把关时的两种动作（停用行或关闭单项配置）。

### 2.4 诊断要能回答「为什么没放行 / 为什么放行了」

- `approved` 是**自动作答次数**，不严格等于最终授权成功次数（官方调用方收到答案后仍会复查 abort）。
- `delegated` + `lastDelegated.reason` 区分 `not-cua` / `disabled` / `aborted` / `cua-mcp` / `error`。
- `config` 读取失败时返回 `null` 并记 `configError`，不能静默展示「默认全开」造成误判。
- `errors` / `lastError` 暴露内部异常；配置默认值只留 `DEFAULT_CUA_AUTO_APPROVE_CONFIG` 一份，schema 与读取器共用，避免两份读取逻辑漂移。

### 2.5 真实 Loader 证据：同形探针 + 禁用反证

headless 沙箱模板不含官方 `ui-cua` 原生提供方，无法在沙箱里实际启动桌面应用——这是**部署缺口**，不是插件失败。为了仍能证明接线，使用临时探针插件：

1. 用真实 `ctx.userQuestions.ask()` + 真实调用方 `exec.agent` 发出与官方源码同形的三类 payload；
2. 另注册一个普通 `user-questions/request` answerer 模拟官方 UI / 其它 answerer；
3. 断言启用的组件把三类 CUA 问题答成官方 approve 标签，而 generic / other-approval / model-impersonation 落到 fallback；
4. 读取共享模块实例的组件诊断，断言 `approved=3`、`delegated=3`、`errors=0`；
5. **反证**：用 extra loader patch 禁用 `dsh-session-enhance-cua` 行后，三类 CUA 全部落到 fallback-human-ui、诊断为 `null`。

2.3.1 把这个探针固化进仓库 `scripts/cua-approve-probe/`（含 `disable-row.yml` 与 README 步骤），下次改动可直接复跑，不必重新写临时探针。

### 2.6 独立审查的低风险发现与处理

审查结论为「通过，无阻断缺陷」，同时提出五类低风险加固，全部采纳并补测：

1. 停用语义过宽 → 全面改写文档与注释；
2. logger 抛错阻断 `next()` → 安全告警封装 + 单测；
3. `cua-app-access` 可再收紧 → 校验 `intent.subject.name` 与问题里的应用名一致、`remember` 精确为 `Always allow / Always deny`、options 数量与标签集合精确匹配；
4. `cua-mcp` 的 `elicit` 被根作用域 `prepend` 抢答 → 主动跳过 `cua-mcp-*` 会话并记 `reason: 'cua-mcp'`；
5. 配置读取两份实现、读失败诊断显示全开 → 统一 `readCuaAutoApproveConfig` + `DEFAULT_*`，`config=null` + `configError`。

这印证了「独立审查要找的是撤销修复后测试会不会红、异常路径有没有出口」，而不是只复述正常路径。

## 3. 可迁移判据（下一轮开发前先看）

1. **先读运行时，再写代码**：确认 seam、事件 waterfall 顺序、scope 过滤、返回值校验、持久化语义；不要凭记忆或文档注释。
2. **只认官方固定形状，其他一律交还**：id、intent、标签、选项集合、问题模板、Host 专属字段逐项校验；模型能填的字段不等于 Host 发的字段。
3. **fallback 就是产品语义**：任何失败/未知/中止/配置关闭/日志异常都不能吞提问、不能拒绝请求；关键路径先 `next()`。
4. **「停用」与「撤销」分开写**：区分停止未来行为、释放内存句柄、撤销已持久化授权；文档写清官方状态由谁保留。
5. **别抢别的消费者的策略**：同一 seam 上可能有多个 `prepend` 监听器（如 `dsh-qq-questions` 对审批/首次提示无条件回落，`cua-mcp` 有自己的 consent）；各自窄识别 + `next()` 才能组合。
6. **诊断计数要能归因**：记录类别、次数、最近原因、错误与配置读取失败；不要把「自动作答」写成「授权成功」。
7. **默认值单一来源**：`DEFAULT_*` 常量同时喂 schema、读取器与文档对照测试；两份等价读取器就是下一次漂移。
8. **真实 Loader 验收要分部署缺口**：沙箱缺官方消费者时，用同形探针经真实服务验证，并给出「禁用组件必须变红」的反证；探针不入库真实 profile，用完销毁沙箱。
9. **审查发现的边缘缺陷要补单测**：异常路径（logger 抛错、配置读取失败、注册失败）必须有能证明「仍走官方路径」的用例。
10. **文档与实现同一次提交**：README 组件表/配置表/停用/安全提示、locale 描述、CHANGELOG、package 版本、About 一次收口，并用防漂移测试锁住。
11. **Windows 上读中文文件用 `read` 工具**：PowerShell 控制台常把 UTF-8 显示成乱码；不要据此判断文件损坏。
12. **本机安装 = link/profile 登记，不等于运行中进程已生效**：Host 半 + 新 Loader 行需要完整重启 DSH；不要为了生效去重启用户正在跑的宿主。

## 4. 2.3.1 据此做的优化

### dsh-session-enhance 2.3.1

- 新增 `scripts/cua-approve-probe/`：可复用的真实 Loader 回归探针插件（含 `disable-row.yml`、README、locale），使用相对路径导入共享诊断模块，随包分发但不进真实 profile。
- 新增 `test/docs-contract.test.mjs`：对照 `cordis.patch.yml` ↔ README 组件表 ↔ 组件 zh locale；对照 README 配置表默认值 ↔ Config schema（主行、电脑操作免确认两处、谷峰）；检查版本 ↔ CHANGELOG 顶部；检查复盘文档、探针目录与进行中状态。
- README 补充开发复盘指针、探针使用步骤与结构表；更新 CHANGELOG 与版本 2.3.1。
- 本复盘文档（[`docs/retrospective-2.3.0.md`](./retrospective-2.3.0.md)）。

### dsh-plugin-devkit 1.32.0

- `conventions.md` 新增 **§20 自动同意 / 代答 / 拦截官方确认**（识别窄、fail-open、停用≠撤销、不抢其它消费者、诊断与同形探针验收）与 **§9 教训 14**；§4/§7 增加对应验收/自检指针。
- 新增 skill reference `references/consent-and-auto-approval.md`：运行时事实（`userQuestions` / `scopeTarget` / `prepend` / CUA 三类形状 / `cua-mcp` / 持久化状态）、实现清单、探针模板、验收矩阵与反例。
- `SKILL.md` 索引纳入该 reference（保持 <8192 码点）；`test/09-conventions.test.mjs` 增加 §20、教训 14、reference 锚点与指针回归。

## 5. 仍然存在的边界与下次检查表

- 未在真实桌面宿主里实际触发官方 CUA 确认卡片（headless 模板无 `ui-cua` 原生提供方）；探针验证的是确认链路，真实桌面 CUA 需重启后按正常使用验证。
- 官方 CUA 的固定 id / 标签 / 文案 / detail 原文是 0.3.0-rc.5 契约；升级 DSH 后先对照 `packages/computer-use/cua/src/` 更新识别与测试夹具，失配会保守 `next()` 回到人工确认，不会误放行。
- 本插件对自动作答只做会话级放行；不提供撤销官方已保存 `Always allow` / `Always deny` 的功能（由官方 CUA 插件设置页管理）。
- 下次改动前：① 先读运行时与最近复盘；② 明确行为属于「替代/交还/撤销」哪一种；③ 正常、异常、禁用反证、真实 Loader 各留一条证据；④ 文档与默认值用防漂移测试锁住；⑤ 把新教训回写 devkit 规范或 skill reference，而不是只留在会话里。
