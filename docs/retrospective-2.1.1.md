# dsh-session-enhance 开发复盘与经验教训（截至 2.1.1）

范围：本文汇总本插件从 `dsh-session-id`/`dsh-session-inspect` 时代到 2.1.1 的主要事故与修复，提炼可迁移到后续插件开发的判据，并说明 2.1.1 与 devkit 1.29.0 据此做了哪些优化。完整历史见各版本 `CHANGELOG.md`、git 历史与 `dsh-plugin-devkit/skills/dsh-plugin-development/references/lessons-archive.md`。

## 1. 主要事故 → 根因 → 留下的规则

| 事故 | 根因 | 现在的规则 |
|---|---|---|
| 写坏会话日志（2026-11-13） | 直接拼/写日志格式，绕过官方事件语义 | 写会话只走官方 API；修复脚本先备份、默认 dry-run、官方校验器复验 |
| 工具名与随附包 `session_search` 撞名（2026-11-17） | 自造通用名；mock/单测看不到真实注册表冲突 | 工具名先查随附包清单；工作区级 `check-tool-names` 门禁 |
| 手动压缩在 `append` 发布窗口内写会话（1.41.0） | 监听器在 append 窗口内重入写会话 | 事件监听器不在发布窗口内写日志；需要动作时走下一轮确定性步骤 |
| 手动压缩永远做不完 / 摘要空正文（1.41.4–1.42.0） | 无墙钟上限；摘要继承会话的 max reasoning，推理吃光 8192 输出预算；熔断按轮重置等于没有 | 墙钟上限可配；摘要 `reasoningEffort=low`；失败按 transient/aborted/deterministic 分类并冷却；修掉 A 类失败后重跑同一批取证脚本防止变成 B 类 |
| 压缩状态被做成页面/闭包单例（1.42–1.43） | 锁与重试计数不按 session 分区；客户端也只认一个会话 | 一切运行时状态按 `sessionId` 分区（含浏览器半）；验收必须两个会话交替操作 |
| 超时挂错层（1.44.0） | `llm/stream` 事件 waterfall 的 `next()` 不能改参数；复制 options 会丢 `markAgentLoopRequest` 标记 | 唯一可取消收口是 `llm.adapterStream`；事件层只做降级并显式记 `timeoutMode=adapter\|event\|none`；用户主动 abort 不计超时 |
| 自动压缩叠层栈溢出（1.45.4–1.45.12） | `WeakSet.has(service)` 在 Cordis Proxy 下永远不命中；只修了一个 wrapper；`restore` 用 `=== wrapped` 也恒 false | 去重不能按对象身份：用 `Symbol.for` 函数标记 + 捕获原始方法；`restore` 用标记/令牌；修一处后清点同包全部 WeakSet/WeakMap 包装并加 Proxy 形态单测；`proxy-identity-dedupe` lint 门禁 |
| 重复工具与 preset 能力不一致（2.0.0） | 自造 `session_resume_subagents` 与官方 `list_agents`/`send_message` 重叠；`chat` preset 有工具白名单 | 能用官方工具就不自造；工具可见性按 preset 合同测试；README 写清哪个模式可调用 |
| rc.4 的 bash 调用省略 `description` 导致解析回归（2.0.1） | 测试夹具/解析假设了旧 schema；测试也是版本契约 | 新 schema 允许的省略形态必须加夹具；测试断言行为而非依赖可选字段；升级后重跑探针与 fixture |
| Host OOM 崩溃（2.1.0） | 官方 `DomainFacility.open()` 的 `onClosed` 闭包保留 `loadAll()` 的 `tables` 快照；`session_projcache` 启动全量加载 337MB JSON；`coldLogMemo` 缓存最多两份整日志；大会话并发叠加触及 4.19GiB 堆上限 | 内存卫生放常驻插件 Host 半：解除闭包快照引用、只裁非存活会话的可重建投影记录、冷日志交接缓存按 TTL、堆阈值 GC/告警、诊断进 `context/diag`；用真实缓存副本做真实 Loader A/B，而不是只看单测/空沙箱 |

## 2. 可迁移的十条经验

1. **现象不等于根因，先量再改。** OOM 不是「某个大会话」而是「闭包保留了快照」；压缩慢不是「阈值太晚」而是「摘要请求重放整段 + 推理吃光输出预算」；卡住先看会话日志最后事件属于中断/通知/压缩/误报/无动作哪一类。量化工具：`session-context-profile.mjs`、`session-prompt-profile.mjs`、`session-tool-table.mjs`、`devkit_status` 的 heap 字段、`heap-snapshot-summary.mjs`。
2. **运行时 seam 决定能力上限。** 读运行时源码确认存在性与唯一收口（`llm.adapterStream`、`ctx.tools.include`、`settings` RPC），不要发明运行时没有的配置（例如不存在的「非流式超时」）。
3. **包装别人的对象要可去重、可回滚、可清一类。** 用 `Symbol.for` 标记而不是对象身份；保存并恢复原始方法，不用 `=== wrapped` 判断；HMR 时丢弃旧 wrapper；每个 wrapper 都要有触发/拒绝计数。
4. **所有有状态能力按会话分区。** 锁、忙碌、队列、计数器、客户端 UI 状态都以 `sessionId` 为 key；跨会话验证要显式测「A 忙时 B 可用」。
5. **失败不能静默。** 不写 `catch {}` / `return ''` 伪装成空数据；错误要分类（transient / aborted / deterministic）、确定性失败立刻冷却、日志可回答「哪个会话、哪一步、第几次、多久、为什么」。
6. **缓存只清派生数据，并写清边界。** 会话事件、附件、配置是用户资产，不自动删；投影缓存与冷日志交接缓存可重建，但必须只保留 live 会话/按 TTL、分批让出事件循环、注明冷会话首次打开变慢。服务/内部字段缺失要能力探测 + warn + 诊断，而不是静默失效。
7. **配置与界面同一事实源。** Config schema、`readOption`、客户端 `SettingsFormModel` 字段、词典、README、CHANGELOG 同一次提交；只加 Host 配置而不接设置页，用户保存设置时可能把偏好覆回默认，也根本看不到开关。
8. **验收按证据层分级且必须能证伪。** 纯函数三态单测 → Cordis Proxy 形态 mock → 真实 Loader 沙箱（带真实缓存/导出副本）→ 会话日志/HTTP 矩阵/UI 截图 → 真实规模回放。判据是「撤掉修复，这条验证会不会变红」；只跑正常路径或空数据不算。
9. **工具契约与文档都要门禁化。** 严格 JSON Schema、`render(_args, value)`、无数据也有明确结论；README 只描述当前版本与能力全集；locale/lint/toolname/client-bundle/release 门禁全跑；把可复用教训写进 devkit 的约定、skill reference 或脚本，而不是只留在会话里。
10. **发布与生效是最后一步。** 按档位升版本、同提交更新 CHANGELOG/README/词典、推送并打 annotated tag；Host 半改动必须完整重启 DSH，浏览器半 F12 重载；用 `check-profile-links` 确认 workspace-link 而非旧拷贝；沙箱与临时文件收尾清理。

## 3. 本轮据此做的优化

### dsh-session-enhance 2.1.1

- 设置页正式暴露「宿主内存卫生」开关（`memoryHygiene`）：`SettingsFormModel` 字段、投影状态、中英文词典与渲染 smoke 测试齐全；Host 侧 `Config` 的 volatile 值保存后下一轮巡检生效。
- 内存卫生诊断补全：`retentionSupported`（官方 `storageDomain` 内部形态是否仍可打补丁）、`warningCount` / `lastWarning`；同形故障不重复刷屏；形态变化时只 warn 一次并让诊断可见，避免未来 DSH 升级后修复静默失效。
- 新增 Cordis 同款 Proxy 形态回归（`onClosed` 赋值落 raw target、通过 Proxy 调用仍能清理表）与阈值/关闭/诊断单测。
- README 补充「设置页可关」与已知边界（活会话本身的日志仍占内存，本模块不清会话数据）；`package.json` 描述与 `locale/en.json` / `zh.json` 同步写入宿主内存卫生能力。
- 新增本复盘文档。

### dsh-plugin-devkit 1.29.0

- `scripts/heap-snapshot-summary.mjs`：不整文件 `JSON.parse` 的大堆快照摘要器，`--keys identity,rows` 可直接找同形状对象与强引用持有链（`test/42`）。
- `devkit_status` 新增 `heapUsedMb / heapLimitMb / heapRatio / heapPressure`（≥80% 出 note），把 OOM 从「崩了才知道」变成随时可量。
- `conventions.md` §7 增加内存/缓存卫生验收自检；§9 教训 9 补工具与细节指针。
- 新增 skill reference `references/host-memory-and-cache-hygiene.md`（内存/缓存设计清单、运行时包装、长期会话、反例），SKILL.md 索引保持 <8192 码点。

## 4. 仍然存在的边界（如实记录）

- 本插件清理的是**可重建缓存与快照保留**，不缩小仍在活跃的大会话自身的事件日志；跨天超大会话仍应分阶段/开新会话，必要时重启宿主释放瞬态堆。
- 官方 `storageDomain` 的 `onClosed` 闭包保留快照是运行时实现细节；若未来 DSH 改动字段，插件会 `retentionSupported=false` 并 warn，而不会假装生效。
- `coldLogMemo` 交接缓存清理会让个别冷会话首次读取重放一次日志（更慢但不丢数据）；投影缓存清理后冷会话首次打开同理。
- 未做的能力（Snip 历史剪除、单独上下文折叠、阻塞请求等）见 README「已知边界」；不做不等于隐藏，原因已写明。

## 5. 下次改动前的最小检查表

1. 这属于哪个既有机制（压缩 / 超时 / 重试 / 门限 / 缓存 / UI）？先读对应运行时源码与最近 CHANGELOG。
2. 有没有可量化的「改前 / 改后」？先跑量化脚本或写小探针（隔离在沙箱，探针不进仓库）。
3. 失败路径、并发/跨会话、HMR/Proxy、重启/生效方式是否各有验证？
4. 配置、界面、词典、README、CHANGELOG、版本号是否一次提交收口？
5. 单测、真实 Loader 回归、静态门禁、远端发布检查是否都过？有没有可以固化成脚本/门禁的重复劳动？
