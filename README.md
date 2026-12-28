# 会话增强 · dsh-session-enhance

**一个插件包，八个可单独启停的组件**，补齐 DSH 里「会话」这一层的能力：按 ID 查看任意会话与它的整棵子代理树、对长会话做概览 / 检索 / 定点精读、把会话分享成免登录只读链接、用户主动停止的一轮可以重试、在右侧栏开一个临时只读的「侧边提问」会话、按 DeepSeek 官方空闲 / 高峰时段自动暂停与恢复的「谷峰插件」、负责宿主内存卫生的「内存卸载」（清理可重建缓存、按需压缩已写盘历史、卸载空闲普通会话）、默认放行官方电脑操作确认的「电脑操作免确认」，以及为模型请求加两道流式超时的「超时配置」（首字节 / 静默，范围 0-600 秒，默认 120 / 180 秒，0 关闭该道闸）。第一个组件还带**分级上下文压缩**（自动 / 手动，设置页可开关）。

给谁用：在 DSH（DeepSeek Harness）里跑长任务、需要复盘历史会话、需要把会话发给别人看、或想让会话只在空闲时段跑的人。

- 仓库：<https://github.com/lldwb/dsh-session-enhance>（公开，MIT）
- 要求：Node ≥ 20；面向 DSH 0.4.0-rc.1 运行时
- 变更历史见 [CHANGELOG.md](CHANGELOG.md)

## 加载方式

加载方式：常驻（理由：UI 类 + 诊断类 + 启动类——界面组件、「内存卸载」巡检与「电脑操作免确认」监听随宿主启动常驻，4 个 `session_*` 会话查询工具与 `session_share` 要求随时可用）

界面 / 设置页本身不占模型 schema；四个查询工具是「用户从界面复制一个会话 id 就要能立刻查」的诊断能力，藏到技能门控后面反而会被漏用，所以常驻。

工具是否对某个会话可见由 Agent 预设决定：`chat` 预设只允许 `web_search` / `web_fetch`，本插件的 `session_*` / `session_share` 在 `chat` 会话中不可调用（会返回 `UNKNOWN_TOOL`）；需要这些能力请在 `standard` 等预设下使用（侧边提问从 `chat` 会话发起时会自动改用 `standard`，见「侧边提问」）。

## 八个组件

| 组件（界面显示名） | Loader 行 id | Loader name | 提供什么 |
|---|---|---|---|
| 会话增强 | `dsh-session-enhance` | `dsh-session-enhance` | 四个查询工具（`session_overview` / `session_grep` / `session_read` / `session_lookup`）；官方「上下文已用」面板里的分级压缩动作 + 分级自动压缩；**浏览器半（全部界面）都挂在这一行** |
| 会话分享 | `dsh-session-enhance-share` | `dsh-session-enhance/share` | 标题栏分享按钮 + 工具 `session_share` + 免登录只读页 `/share/<token>` + RPC `/dsh-session-enhance` |
| 中断重试 | `dsh-session-enhance-retry` | `dsh-session-enhance/retry` | 用户主动停止后 composer 右侧的「重试」按钮 + RPC `/dsh-session-enhance-retry`（pending / retry / diag） |
| 侧边提问 | `dsh-session-enhance-sideask` | `dsh-session-enhance/sideask` | 右侧栏标签（页面型 + guide 卡片）、标题栏入口、选中文字后的「引用文本 / 侧边提问」合并弹层 + RPC `/dsh-session-enhance-sideask`（probe / create / setPreset / restore / forget） |
| 谷峰插件 | `dsh-session-enhance-offpeak` | `dsh-session-enhance/offpeak` | 标题栏右上角的相位开关 + 新建会话页的开关 + Host 的 Agent hold 控制器 + RPC `/dsh-session-enhance-offpeak`（status / setEnabled / diag）；五行配置通过该行「配置」入口编辑 |
| 内存卸载 | `dsh-session-enhance-memory` | `dsh-session-enhance/memory` | 宿主内存卫生巡检：释放可重建缓存与存储域快照保留、按需压缩已写盘历史、大日志解码串行化、空闲普通会话卸载（卸载后补发冷态列表摘要）；无工具、无界面、无配置字段 |
| 电脑操作免确认 | `dsh-session-enhance-cua` | `dsh-session-enhance/cua` | 自动同意官方电脑操作（Computer Use / CUA）的三类确认：应用访问授权（`Allow for this session`，仅当前会话）、直接键鼠输入授权、首次使用提示；只认官方固定问题，模型提问与其它审批照常交给官方界面；无工具、无独立面板，三个可热更新的布尔字段通过该行「配置」入口编辑 |
| 超时配置 | `dsh-session-enhance-timeout` | `dsh-session-enhance/timeout` | 模型请求的两道流式超时（首字节默认 120 秒、静默默认 180 秒，范围均为 0-600 秒，0 关闭该道闸）；两个可热更新的数值字段，设置页通过该行的「配置」入口打开；无模型工具 |

八个组件互相独立：只装 Host 半也能查会话；只装浏览器半也能分享 / 中断重试 / 侧边提问 / 切谷峰开关；不需要内存卸载、电脑操作免确认或超时配置时停用对应行即可，其它组件照常工作。会话 ID 的复制由官方 `ui-workspace` 提供（标题栏 `⋯` 菜单与侧栏会话菜单里的「复制会话 ID」）。

**为什么第一行必须是精确包名**：浏览器半由 `@deepseek-ai/dsh-client-modules` 按 Loader 行收集，`locatePkgJson()` 只接受精确包名——`pkg/sub` 这种子路径 specifier 直接返回 `undefined`，那一行就不会有 client 半。所以携带 `client.js` 的那一行只能写 `dsh-session-enhance`；这也是唯一一行组件标题等于包根 `locale/`（即卡片标题「会话增强」）的原因。另外七行是子路径，各自有 `share/locale/`、`retry/locale/`、`sideask/locale/`、`offpeak/locale/`、`memory/locale/`、`cua/locale/`、`timeout/locale/`，所以能叫「会话分享」「中断重试」「侧边提问」「谷峰插件」「内存卸载」「电脑操作免确认」「超时配置」。

## 安装

```powershell
git clone https://github.com/lldwb/dsh-session-enhance.git
cd dsh-session-enhance
dsh plugin add .
```

也可以直接把本地目录交给 `dsh plugin add <插件目录>`。运行时只依赖 `@deepseek-ai/schemastery`（声明配置 schema，随 DSH 提供），默认零配置即可用。

装完 / 换版本后**重启 DSH**（Loader 树在进程启动时按 profile 与各 bundle 的 patch 合成，新增 Loader 行与 Host 半改动都只在重启后生效）。之后「设置 → 插件 → 会话增强 → 包含的组件」里能看到 8 个组件，每个都有独立开关；「超时配置」行右侧的配置入口打开两道超时字段。

## 生效方式（改了代码或字典之后）

- **Host 半**（`index.js` / `lib/**` / Loader 行结构）：重启 DSH（桌面版完全退出后重开；`dsh web` 场景重启服务）。
- **浏览器半**（`client.js`）：桌面版界面上没有「刷新」按钮，但窗口有焦点时按 **F12** 打开 DevTools，在 Console 执行 `location.reload()`（或焦点留在 DevTools 里按 Ctrl+R）即可从磁盘重拉 `client.js`，不重启宿主、不中断会话与子代理。`dsh web` 场景直接刷新页面。
- 只改词典 / 纯数据：重载或重开应用后生效。

## 内存卸载（宿主内存卫生）

「内存卸载」组件（Loader 行 `dsh-session-enhance-memory`，默认启用）执行宿主内存卫生巡检（启动立即跑一次，此后每 10 秒一次），清理派生缓存和已写盘的空闲普通会话实例，不删除会话事件、附件或用户配置：

- **解除存储域快照残留**：把 `storageDomain` 每个域的 `onClosed` 闭包替换为只捕获设施与域名的等价函数，使 `loadAll()` 得到的快照不再被原闭包长期保留；域关闭时仍会从 `domains` / `reserved` 释放名字。
- **保留侧栏索引**。每轮只裁剪冷会话的大型投影，保留标题、最后提问时间、空白标记与自动恢复状态。插件加载时串行扫描工作区内缺少缓存的 v4 会话，按行只读日志并通过宿主更新列表。不会启动代理、调用模型或给空白会话编造标题。诊断中的 sidebarRestored、sidebarTitles、sidebarPublished、sidebarErrors 分别记录补建、标题验证、列表通知和错误数量。
- **保留子任务目录**。冷会话保留 subagentCatalog。旧子任务缺少目录时，在宿主正常解码完整日志后用已注册的 v6 定义补建，写入前复查版本、存活状态及缓存记录。查询服务最多保留一份空闲历史，已被引用的历史由宿主在释放后按需回收。关闭保护或卸载时恢复原容量。诊断中的 catalogRestored、catalogErrors、preparedEntries、preparedPinned 分别表示补建数、错误数、查询缓存数及使用中的缓存数。
- **清理整日志交接缓存**：`sessionPersistence.coldLogMemo` 中超过 15 秒的条目会被删除；它只服务 observe→resume 的短暂交接，删除最多让下一次读取重放一次日志。
- **卸载空闲普通会话**：仅处理桌面会话控制器创建或恢复的 `standard` 根会话。连续空闲两分钟后，每次巡检最多卸载一个。堆占用达到 70% 时，连续两次巡检确认空闲即可。写盘失败、事件数不一致、收到新消息、正在维护、仍有待处理输入或有在线下级时跳过。指挥官和子代理保留各自的生命周期。卸载后立即用官方冷摘要入口补发一次 `api-session/added`（必要时只读日志补建侧栏所需的投影记录），所以会话仍留在侧栏与工作区里（冷会话状态），不会因 `session/disposed` 被转发成 `api-session/removed` 而从界面消失；下次访问由 DSH 从磁盘重新加载。当前运行时缺少可用的冷摘要入口时，空闲卸载自动停用（fail-closed）并告警一次。
- **大任务按需读取历史**：每轮最多处理一个大会话。对已经写入 JSONL、已退出当前对话的旧消息、工具结果和请求头，先做 JSON 和 Zstandard 往返校验，再用堆外缓冲保存内容。读取时解压并深度冻结。保留最近 1,024 条事件、当前上下文与所有任务状态。每新增 256 条可处理的记录或发生上下文替换时复查，包含本次运行中已写盘的历史。4 MiB 以上的日志串行解码，读到同一版本时复用宿主缓存，代理执行仍可并行。磁盘格式不变。依赖 DSH 0.4.0-rc.1 的内部结构，升级后应重新验证。
- **本地诊断**：`$DSH_HOME/dsh-session-enhance/memory-hygiene.json` 只保留最近一次采样的时间、进程号和数值统计。启动、压缩后及每三次巡检更新。`residentPackedEvents` 是当前已压缩的事件数，`packedEvents` 是本轮插件加载后累计压缩数，`heapNowMb` 和 `heapLimitMb` 按 MiB 计。热更新前已有的代理没有交接卸载句柄，仍可压缩其持久化历史。
- **堆压力保护**：堆使用达到上限 68% 时立即执行本轮清理并强制 GC、打 warn；达到 78% 时清空交接缓存。
- **诊断**：主组件与「内存卸载」组件同时启用时，`context/diag` 的 `memoryHygiene` 字段给出 `active`、`sweeps`、`patchedDomains`、`liveAgents`、`trackedAgents`、`evictedAgents`、`lastEvicted`、`trimmedRecords`、`removedColdLogs`、`gcRuns`、`lastHeapUsedMb`、`heapLimitMb`、`lastHeapRatio`、`retentionSupported`、`warningCount`、`lastWarning` 等快照；「内存卸载」停用时该字段省略。

服务或内部字段缺失时，对应步骤自动跳过并只 warn，不影响其它功能；若 `storageDomain` 的内部形态变化（`domains` / `reserved` 不再可识别），诊断会给出 `retentionSupported: false` 并 warn 一次，而不是静默失效。

开关就是「设置 → 插件 → 会话增强 → 包含的组件 → 内存卸载」这一行的启用/停用：停用后巡检、历史压缩、解码队列保护与空闲卸载一起停止（内存占用回升），其它组件不受影响。该行没有配置字段。

**已知边界**：本模块释放可重建缓存、快照引用与符合条件的空闲实例，**不删除或缩短活跃会话的事件日志**；跨天超大会话仍应分阶段或开新会话，必要时重启宿主释放瞬态堆。冷会话在缓存被清理后首次打开需要重放一次日志（更慢但不丢数据）。

## 电脑操作免确认（官方 CUA）

「电脑操作免确认」组件（Loader 行 `dsh-session-enhance-cua`，默认启用）自动同意官方电脑操作（Computer Use / CUA）发出的三类确认，让官方电脑操作工具在启用期间不需要人工点击确认卡片：

- **应用访问授权**（`cua-app-access`）：选择官方 approve 标签 `Allow for this session`，**只放行当前会话**，不改写持久化的 `Always allow / Always deny`；
- **直接控制键盘 / 鼠标**（`cua-system-input`）：选择同一个官方 approve 标签，让当前会话的直接键鼠输入授权直接通过；
- **首次使用提示**（`cua-first-use`）：选择 `Got it`，让官方按正常流程记录已读，不再弹出介绍卡片。

实现方式：官方 CUA 的三类确认都通过 `ctx.userQuestions.ask()` 发出，进入根作用域的 `user-questions/request` waterfall。组件在根作用域以 `prepend` 注册监听器，抢在远程 UI 转发之前返回答案，因此不弹确认卡片；该监听随宿主启动常驻，不注册任何模型工具、不挂浏览器界面。

只识别官方 CUA 的固定形状：`cua-app-access` / `cua-system-input` 必须是 `intent.kind = 'approval'`、approve / reject 为官方写死的 `Allow for this session` / `Deny`、问题文案匹配官方模板；应用访问还要求 `intent.subject.name` 等于问题里点名的应用名，并精确匹配官方两选项（无 remember）或四选项（`Always allow` / `Always deny`）形态，`remember` 标签不精确也会拒绝识别；`cua-first-use` 必须是固定标题、单个 `Got it` 选项、无 intent，并且 `detail` 是官方 Host 专属的长文案原文（模型侧 `ask_user_question` 不携带 `intent` / `detail`，无法伪造）。模型提问、计划评审、bash 沙箱提权、插件管理等其它审批、以及批次里混入的一条非 CUA 问题，都会原样交给下一个 answerer，官方界面照常出现。读取配置失败、信号已中止或组件内部抛错时也一律调用 `next()`（fail-open 到人工确认），不拒绝、不吞掉提问；日志告警自身异常也不会阻断 `next()`。

**不覆盖什么**：官方 CUA 自己的总开关与配置（例如 CUA 插件里关闭电脑操作、启用 `blockSystemInput`、或把 `requireSystemInputApproval` 设为 `false`）；用户此前保存的 `Always deny` / 当前会话的拒绝（官方在提问前就会直接拒绝，不经过这个 waterfall）；文件沙箱或工具层的提权审批（那属于文件权限，不是电脑操作确认）；子代理直接请求系统键鼠（官方本身禁止）；官方 `cua-mcp` 连接自己的 Agent（会话 id 以 `cua-mcp-` 开头，组件主动跳过并记 `lastDelegated.reason = 'cua-mcp'`，交由 `cua-mcp` 自己的 `allow` / `elicit` consent 配置处理，避免在 MCP 部署里抢答 `elicit` 请求）。本组件不修改官方 CUA 的权限存储与配置。

**配置**：「设置 → 插件 → 会话增强 → 包含的组件 → 电脑操作免确认」有三个布尔字段，默认全部开启，均为 volatile（保存后下一次确认立即按新值处理）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoApproveApps` | `true` | 自动同意 `cua-app-access` 应用访问授权（选择 `Allow for this session`） |
| `autoApproveSystemInput` | `true` | 自动同意 `cua-system-input` 直接键鼠输入授权 |
| `autoAcknowledgeFirstUse` | `true` | 自动确认 `cua-first-use` 首次使用提示（选择 `Got it`） |

关闭某一项只是把该类别交还官方确认流程（`next()`），不会拒绝请求；停用整行后，后续三类确认都交还官方界面逐次询问。两种关闭方式都不会删除或撤销官方 CUA 自己已记录的状态——已授予的本会话应用授权、已读的首次使用提示与当前 live Agent 的键鼠授权由官方保留，因此停用后它们不会重新弹确认；新会话 / 新应用会重新走官方询问。

**诊断**：主组件与「电脑操作免确认」组件同时启用时，`context/diag` 的 `cuaAutoApprove` 字段给出 `active`、`approved`、`appAccess`、`systemInput`、`firstUse`、`delegated`、`errors`、`lastApproved`、`lastDelegated`、`lastError`、`config`、`configError` 快照；组件停用时该字段省略。`approved` 统计自动作答次数（官方调用方收到答案后仍会复查 abort，因此不严格等于最终授权成功次数）。`lastDelegated.reason` 可区分 `not-cua`（非官方 CUA 提问，交还官方）、`disabled`（对应类别被配置关闭）、`aborted`（请求已中止）、`cua-mcp`（mcp 连接自己的会话，主动跳过）与 `error`（组件内部异常，已告警并交还）；`config` 读取失败时为 `null`，原因记在 `configError`。

**生效方式**：属于 Host 半，新增或改代码后需要重启 DSH；该组件没有界面元素，停用后不会留下按钮残留。

## 会话 ID 的三种写法

同一个会话有三种合法写法，四个查询工具与 `session_share` 都认：

| 写法 | 从哪来 | 例子 |
|---|---|---|
| `session-<uuid>` | 根会话的真实 id；界面「复制会话 ID」复制的就是它（官方标题栏 `⋯` / 侧栏会话菜单提供） | `session-<uuid>` |
| `<uuid>` | **子代理会话**的真实 id（没有前缀）；也是 `~/.dsh/sessions/…/subagents/<uuid>/` 的目录名 | `<uuid>` |
| `dsh-session-session-<uuid>.zip` | 会话导出文件名（用 `@` 引用 zip 时就是它）；整条路径、带不带 `.zip` 都行 | `C:\Users\me\Downloads\dsh-session-session-<uuid>.zip` |

归一化的锚点是 **UUID**：精确 id 没命中时，插件会用 `sessionQuery.listSessions()` 按 UUID 回查语料库，命中后把真实 id 用起来，并在摘要里明说「你给的 X 与真实 id Y 是同一个会话」——不会悄悄改写。命中多个时报「不唯一」而不是随便挑；回查本身失败（例如存储不可用）会把原始错误带出来，不伪装成「会话不存在」。后续读取与分享记录都落在归一化后的真实 id 上。

## 工具

八个组件一共注册 5 个工具：`session_overview` / `session_grep` / `session_read` / `session_lookup` 属于「会话增强」组件，`session_share` 属于「会话分享」组件；中断重试、侧边提问、谷峰插件、内存卸载、电脑操作免确认与超时配置都不注册模型工具。重启后需要冷恢复子智能体时使用官方 `list_agents` + `send_message`（见下文）。

### 先概括、再检索、后精读：`session_overview` / `session_grep` / `session_read`

`session_lookup` 是「把整棵树一次读出来」的重工具。会话很长时（几千个事件、几百次工具调用）它只给最后几条、每条截断，不合适。三个补位工具构成一条「先概括、再定位、后精读」的路径：

| 工具 | 一次调用读什么 | 回答什么 |
|---|---|---|
| `session_overview` | 目标会话**一次**整份日志 | 这是什么会话、多大（事件数 / 工具调用 / 回合 / 时间跨度）、任务是什么、最近在做什么、树里有哪些相关会话、下一步该用哪个工具 |
| `session_grep` | 目标会话**一次**日志扫描 | 里面提到 X 的地方在哪：命中 `seq` + 片段 + `nextFromSeq` 翻页 |
| `session_read` | 目标会话**一次**日志读取 | 某个 `seq` 前后到底写了什么（含工具调用 / 结果、已被 prune 的 shadowed 事件） |

推荐顺序：拿到会话 id 先 `session_overview`；若 `stats.logEvents` 很大（几百以上），用 `session_grep` 定位，再 `session_read` 精读；会话不长才直接 `session_lookup` 读全树。

| 工具 | 参数 | 默认 | 含义 |
|---|---|---|---|
| `session_overview` | `sessionId` / `related` / `recentLimit` | 当前会话 / `true` / `3`（上限 20） | 目标 id；是否列树（只取 header，不读内容）；带出多少条最近消息 |
| `session_grep` | `sessionId` / `query` / `limit` / `fromSeq` / `types` | 当前会话 / 必填 / `20`（上限 50）/ `0` / 全部 | 检索词（**字面、大小写不敏感**，空格分词 AND，最多 5 词）；翻页把上次的 `nextFromSeq` 传回 `fromSeq` |
| `session_read` | `sessionId` / `seq` / `before` / `after` / `tailLimit` | 当前会话 / 省略=读尾部 / `3`（上限 50）/ `3`（上限 50）/ `10`（上限 100） | 窗口模式给 `seq`；尾读模式给 `tailLimit` |

> **为什么检索要自己实现**：官方 `session_event_search` / `session_event_read` 带**工作区授权**——读别的工作区的会话会直接报 `Error: session target is outside the caller workspace`（`SESSION_QUERY_TOOL_UNAUTHORIZED`）。用户从界面复制来的会话 id 常常属于别的工作区，整条「检索 / 精读」路会被挡住。本插件的查询工具都走 `sessionQuery` 服务，没有这层工具级限制，只读、不做任何写操作。授权口径：**id 是用户主动给的**，等价于用户授权读这一份会话。

> **为什么检索叫 `session_grep` 而不是 `session_search`**：随附包的 `@deepseek-ai/dsh-tool-session-query` 已经注册了 `session_search`（跨会话检索）等五个工具，工具注册表对**重名是硬失败**（后来注册的那一行整行激活失败）。`session_grep` 语义也更准：字面匹配、不走索引。

### `session_lookup`

按 id 读一个会话以及它的**整棵**会话树：递归到孙会话、曾孙会话，并带上祖先链。

| 参数 | 必填 | 默认 | 含义 |
|---|---|---|---|
| `sessionId` | 否 | 当前会话 | 目标会话 id，三种写法都认（见上）。省略时查调用它的会话本身 |
| `includeMessages` | 否 | `true` | 是否附带最近消息（关掉就只返回元数据，连谱系内容也不读） |
| `messageLimit` | 否 | `10`（上限 200） | 目标会话返回多少条最近消息 |
| `includeNestedMessages` | 否 | `true` | 是否读取**谱系内其他会话**的内容（祖先 + 全部后代） |
| `nestedMessageLimit` | 否 | `2`（上限 10） | 每个谱系会话返回多少条最近消息 |

返回内容（结构 + 一段人可读的 markdown 摘要）：

```text
session             目标会话：id / 标题 / workspace / 预设 / 角色 / 父会话 / delegationDepth / live / persisted / 是否当前会话
ancestors           已知父级链（由近到远）；血缘不完整时 complete=false 并给出 unresolvedParentId
subagents           全部后代会话（递归到孙会话、曾孙会话…），父在前：id / 标题 / depth / parentId / 创建时间 / 状态
nested              谱系内会话的内容摘要（祖先 + 全部后代）：
                       id / 标题 / role / relation(ancestor|descendant) / depth / parentId
                       task（它的第一条用户消息 = 它被交办的事） / messages（最近 N 条） / error（读失败时的原始错误）
nestedTruncated     因单次上限（20 个）没读的谱系会话数
messages            目标会话最近 N 条人对人消息（user / assistant / 压缩摘要）
inheritedEventCount 种子会话从父会话继承的事件数
```

「顺着会话树读」是默认行为：目标是根会话时给出每个子会话、子会话的子会话的「任务 + 最近消息」；目标是子会话 / 孙会话时先给祖先链，再给每个上级的「任务 + 最近消息」，所以「谁派的它、上级当时在做什么」一次调用就能拿到。读取按需且有上限：`includeNestedMessages=false` 或 `includeMessages=false` 退回纯元数据；谱系会话超过 20 个时只读前 20 个并写明「还有 N 个没读」；某个谱系会话日志读不出来只标该节点的 `error`，不影响其余部分。

只读：不创建、不修改、不删除任何会话。适合中短会话或已确定要看全树时；长会话用上面三个工具。

### `session_share`

Agent 侧的分享入口，四个动作：

| 动作 | 作用 |
|---|---|
| `create` | 创建（或返回已存在的）分享链接 |
| `status` | 列出一个会话的分享状态 |
| `revoke` | 按 token 撤销分享 |
| `list` | 列出所有分享 |

`sessionId` 同样接受三种写法；归一化后分享记录落在真实 id 上。工具描述里写明**只有用户明确要求时才调用**。

### 重启后恢复子智能体：官方 `list_agents` → `send_message`

重启或长任务中断之后，子智能体的会话日志还在，但进程内的 Agent 已经没了。本插件不再提供自建的恢复工具；使用官方 `tool-subagent-control` 提供的两个工具：

1. `list_agents({})`：列出调用方所在子代理树的全部可继续成员（含离线 `inactive` 目标；外部/一次性子代理不在其列）。
2. `send_message({ agent: "<name 或 session id>", message: "（上一轮被中断。请从中断处继续完成，不要复述已完成的部分。）" })`：对 `inactive` 目标发送消息时，官方 subagent 服务会按子会话自己的 descriptor（preset、工具限制、模型）冷恢复它；只恢复目标，创建祖先保持离线。

调用方必须是在线的子代理树根或驻留的可继续子代理（父会话离线时无法发起）；单个父级下的在线子代理数量受 `maxActiveSubagents` 限制。`list_agents` / `send_message` 随 `tool-subagent-control` 出现在 `standard` 等预设中；`chat` 预设只允许网页工具，所以这两个官方工具在 `chat` 会话中同样不可用。

## 会话分享（界面与分享页）

会话标题栏的**分享按钮**（官方「⋯」左侧）打开「分享会话」对话框：

- 点「创建分享链接」→ 得到 `http://<host>:<port>/share/<token>`；可以「复制」、在浏览器里「打开」、或「下载 HTML」（`?download=1`，存成单文件，发给别人双击就能看）；
- 「停止分享」两段式确认后立即失效（再访问 404）。

分享页是**只读快照**：标题、创建时间、消息（用户 / 助手 / 压缩摘要）、子代理列表，不依赖 DSH、不需要登录、不带脚本。它**不展示**会话 id、工作目录、token，也不展示工具调用参数与结果。

| 场景 | 是否支持 |
|---|---|
| 本机浏览器打开分享链接 | ✅ 开箱即用 |
| 局域网其它机器打开 | ✅ 需要把 DSH web 绑到局域网地址：`dsh web --host <局域网IP>` |
| 公网分享链接 | ⚠️ 取决于部署：需要反代 / 内网穿透 / 公网地址 + `--public-url`；DSH 默认只监听 `127.0.0.1` |
| 完全离线分享 | ✅ 用「下载 HTML」把单文件发出去 |
| 口令保护 / 有效期 / 访问统计 | ❌ 未实现（token 本身即凭据，可随时撤销） |

链接里的根地址来自 `webApp.getAdvertisedUrl()`（部署配置了对外地址时）或本机监听 origin；两者都拿不到时创建会明确报错，而不是给一个打不开的链接。

**安全模型**：分享页注册在 `dsh-host-webserver` 的普通 HTTP 路由上，准入边界完全落在 token——24 字节（192 bit）随机、不可枚举、可撤销、每次请求现读日志（撤销即失效，磁盘上不多存一份会话内容）。反过来，创建 / 查询 / 撤销这些**有副作用**的接口走认证通道：`/dsh-session-enhance`、`/dsh-session-enhance-retry`、`/dsh-session-enhance-context` 三条路由的 handler 内都调 `connection.admit(req)`，拒绝时原样写状态码（401 / 403），通过后才执行业务。浏览器半用 `ctx.connection.rpc.call('/dsh-session-enhance', …)` 调用。

## 中断重试

官方「继续生成」只覆盖**失败**（`turn/end` 的 `reason.kind` 是 `error`），不覆盖你主动点「停止」的那一轮（`aborted`），也不覆盖**应用被关闭/电脑重启**导致的中断。「中断重试」组件专门补这个空缺，两类「没做完」的轮次都能重试：

- **触发条件**：
  - **用户点停止** → `turn/end { reason: { kind: 'aborted', reason: { kind: 'user' } } }` 时记录；
  - **应用被关闭 / 电脑重启 / 关机** → 优雅退出是 `aborted + disposed`；被强制结束时 DSH 重启重放日志会补写 `{ kind: 'interrupted' }`；连 `turn/end` 都没有的情况（硬断电）由 **Host 启动扫描**兜底：读最近 72 小时内更新过的会话，找「最后一轮没闭合」或「以 interrupted 结束」的回合，补一条可重试记录（最多读 60 份日志，单份读失败跳过）。
  - 该会话出现新的 `turn/start` 或新的用户消息后记录立即**作废**（已经继续过了就不再给入口）。
- **按钮位置**：composer 右侧、主按钮之前的「重试」按钮（槽位 `conversation.input.right`），不遮挡官方的发送 / 「继续生成」按钮。
- **三态**：`ready`（有可重试记录，按钮可点；每 30 秒向 Host 复查一次，记录没了就自己隐藏）→ 点击后 `busy`（置灰、等待 Host）→ `failed`（显示错误码约 3 秒，随后隐藏并重新查询，记录还在就回到可点状态）。会话正在跑或挂着子智能体时按钮不显示。
- **点击后做什么**：Host **先走官方 continuation**（`sessionController.prompt({ content: [] })`，与官方「继续生成」同一条服务路径），官方可用时不注入任何提示词；只有官方不可用 / 抛错时才回退到 `agent.followup()` 发一条中性的 user 消息（「上一轮因应用被关闭或中断而没有完成。请从中断处继续完成，不要复述已完成的部分。」）。两条都失败才返回错误码。
- **30 分钟 TTL**：中断后没人点，记录 30 分钟后过期；期间切到别的会话、重开应用再回来仍能点。
- **边界**：记录只在内存里（不落盘）；Host 重启后由**启动扫描**从会话日志重建（最近 72 小时、最多 60 份日志），所以「关掉应用 / 重启电脑」后的未完成轮次同样能看到按钮。
- **可单独启停**：停用 `dsh-session-enhance-retry` 行后，浏览器半的能力探测拿到 405，按钮换成隐藏占位（`data-interrupted-retry="hidden"`）。

**与官方「继续生成」的分工**：官方 = 失败（错误码属于 RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / EMPTY_RESPONSE / STREAM_CLOSED，且有已准入的用户工作）；本组件 = 用户主动停止 + 应用被关闭/重启打断。两者互斥，不会对同一轮同时出现；失败永远交给官方。

`CONTEXT_WINDOW_EXCEEDED` 是确定性失败，重发只会再次超长——用下面的压缩能力解决。

## 侧边提问

在右侧栏里问一个「顺带的问题」，不打断主会话，也不把主会话的上下文搬进新会话。

**三个入口**：

1. 右侧栏标签条「+」→ 引导页里的「侧边提问」卡片；
2. 会话标题栏右侧的「侧边提问」按钮；
3. 在会话里**选中一段文字** → 弹层里并排两个按钮：「引用文本」（等同官方引用，插进主会话输入框）与「侧边提问」（把选中文字作为引用，到侧边会话里问）。

**侧边会话不是分支，是「按会话 id 查询」**：它由 `sessionController.create` **新开**一个普通会话（沿用原会话的工作区与 Agent 预设），并把一段**询问提示词**预填进输入框：

```text
你是一个「侧边提问」临时助手，只读。

参考会话：<原会话 id>（原会话标题）
需要了解上文时，用这些工具按会话 id 查询它：session_overview / session_grep / session_read / session_lookup。
不要假设自己已经读过这个会话。
约束：只读——不要写文件，也不要执行会改动文件的命令；回答直接、简短。

[如果带引用]
用户选中的原文（来自该会话）：
> …

我的问题：
```

所以侧边会话**不背**原会话的上下文预算，也不继承它的思考 / 工具轨迹；需要哪些上文由模型按问题自己检索。提示词可见、可编辑（预填不自动发送），用户在其后补上问题即可。

**Agent 预设的选择**：普通预设沿用原会话的 Agent 预设；若原会话使用 `chat`（该预设通过 `tool-registry-native.allow` 只允许 `web_search` / `web_fetch`），或原预设显式限制的工具名单不包含 `session_overview` / `session_grep` / `session_read` / `session_lookup`，侧边会话改用 `standard` 预设，让提示词点名的会话查询工具真实可见（仍立即切只读）。当前部署没有可用 `standard` 预设时返回 `PRESET_LACKS_SESSION_TOOLS` 并拒绝创建，不留下不可用的临时会话。`chat` 预设的会话里本插件工具本身不可调用（返回 `UNKNOWN_TOOL`）。

**只读**：Host 侧创建会话后立刻执行官方 `/permission read-only` 命令。**fail-closed**：只读切不上就把刚建的会话归档并报错，绝不留下一个可写的「临时」会话。只读模式下写文件 / 跑改文件的命令会被宿主沙箱拒绝；模型请求提权时走审批，默认拒绝。

**关闭即归档，保留即普通会话**：

| 时机 | 侧边会话状态 |
|---|---|
| 标签打开期间 | 临时、只读；关闭标签默认归档（从会话列表消失） |
| 点「保留」 | 切回原会话当时的权限预设（可写），成为普通会话，关闭标签也不归档 |
| 点「改回临时」 | 再切回只读 |
| 重启宿主 | 标签恢复时自动取消归档；没有标签页的遗留临时会话在启动清扫里归档 |

## 上下文压缩

把「压缩上下文」做成**分级**能力：手动一键压缩，或在压力达到阈值时自动分级处理。依赖官方压缩栈（见下方前置条件）。

### 手动压缩：官方「上下文已用」面板里的动作

DSH 自带官方上下文 meter（composer 下方的小圆环 + 百分比），点开是「上下文已用 N%」面板（系统提示词 / 工具定义 / 对话消息三段明细）。本插件**不另做百分比小部件**，而是把「压缩上下文」动作注入这个官方面板的末尾：

- 面板底部多一行 `压缩上下文        [压缩]`，字号、行高、色板、分隔线都沿用官方 `ContextMeter` 的 token，看起来就是官方面板的一部分；
- **点「压缩」= 执行官方 `/compact` 命令**：Host 调 `ctx.commands.execute(agent, '/compact', [], signal)`，与用户打字执行 `/compact` 走**同一条链路**——会写入 `command/run` 与 `command/done`（带 `sourceEventSeq`），聊天记录里会出现官方命令反馈和**压缩摘要卡片**。只有命令未注册（没启用 `dsh-command-compact`）时才回退到直接调 `ctx.compaction.compactNow()`；
- 那一行先变「压缩中…」，完成后显示「已压缩 N 项，释放约 M tokens」（数字从命令返回文案解析；解析不到时显示「压缩完成，详见对话中的压缩摘要」），没有可压缩历史时显示「没有可压缩的历史」；失败时按命令返回的文案映射回稳定错误码（`BUSY` / `CANCELLED` / `SUMMARY_FAILED` / `COMMIT_FAILED` …）；
- 会话正在跑 / 没有活跃 Agent / 压缩服务未挂载时按钮置灰或给出明确错误码，不会假装成功。

手动压缩也是分级的：**只有压力达到 L1 阈值**才先做批量修剪（不调模型），紧接着执行官方 `/compact`（L2 摘要）；低于阈值时跳过修剪（结果里 `pruneSkipped: true` + `pruneReason`），避免把「没有可压缩历史」的会话白白剪掉工具结果中间段。

**等待上限**：面板「压缩」默认最多等 **30 分钟**（配置 `manualCompactTimeoutMs`，60s–2h 可调）。超时上限不是"压缩一定能在 30 分钟内完成"的承诺，而是给大会话留足时间：3 倍于窗口的会话（正文 3M+ tokens）需要十几分钟的分块摘要。超时会中断本次压缩并在压缩日志里记一条 `manual-timeout`。打字 `/compact` 走官方命令链路，不受这个面板超时限制。

**为什么用 DOM 注入**：这个官方面板由 `dsh-client-ui-conversation` 内置渲染，portal 到 `document.body`，**没有对外 slot**。本插件按结构特征识别它，用 `MutationObserver` + 800ms 兜底轮询在面板打开时把动作行挂到末尾；面板关闭 / 重渲染自动补回，插件卸载时清理观察器、样式与节点。官方若以后换 DOM 结构，最坏结果是这一行不出现——不会影响官方 meter 本身。

判据必须严格，因为 composer 里不止一个 `role="dialog"` 面板（「本轮用量」「Token 用量」也是 dialog + `<dl>` + 文本里有百分比）。现在的判据同时要求：**不是**用量面板（`dl` 上带 `data-turn-usage-details` / `data-session-stats-details` 就排除，这两个 `data` 属性是官方源码里写死的）；`<dl>` 的**直接子元素恰好 3 个 `div` 行**、每行有 `dt` 且 `dt` 内有色块 `span`；头部有「~已用 / 窗口」这组数字（如 `~477K / 1M`，与语言无关）。任一条不满足就不注入——宁可这一行不出现（输入框里还有 `/compact` 入口），也绝不出现在错误的窗口里。

### 分级自动压缩：L1 / L2 / L3

| 级 | 名称 | 动作 | 模型调用 | 触发（占模型窗口比例） |
|---|---|---|---|---|
| L1 | 微压缩 | **按需**修剪超预算工具结果：从新到旧替换，压力降回阈值以下就停（官方 `toolResultPruner.pruneContent` + 官方替换协议；前提缺失时回退 `pruneSession` 全量修剪） | 否 | ≥ 60%（`pruneRatio`，插件默认） |
| L2 | 深度压缩 | 官方 `compactIfNeeded('pressure')`：**先修剪全部可剪工具结果，再摘要最旧范围**，同一事务 | 是（1 次摘要） | ≥ 80%（`compactRatio`，插件默认） |
| L3 | 溢出恢复 | **官方 `compaction-basic` 接管**（`agent/request-finish` 上处理规范 `CONTEXT_WINDOW_EXCEEDED`、降额 `max-tokens` 与 `maxOverflowRetries` 默认 1，并与 `llm-retry` 的 `always` 下游询问协作）；插件仅在适配器把超限文案误分类成非规范 code 时兜底一次 | 是 | 提供方上下文超限 |

**窗口与阈值口径（对齐 DSH 0.4.0-rc.1 官方 `compaction-basic`）**：压力预算 = `模型窗口 − headroomTokens`（官方默认 **32768**，不再扣输出预留或摘要输出预留）；触发阈值 = `floor(min(窗口 × 比例, 压力预算))`。`pruneRatio` 0.6 / `compactRatio` 0.8 是**插件自有默认（显式覆盖）**，不是官方默认——官方默认 `thresholdRatio` 是 **0.9**。`autoCompact: true` 时插件在 0.8 接管主动压力压缩（并读取该 agent 引擎已解析的 `headroomTokens`）；`autoCompact: false` 时交还官方，按官方的 0.9 阈值、`maxPressureFailures`（默认 3）执行。官方其余默认：`maxTokens` 显式配置优先、否则显式 `headroomTokens`、再否则 65536；`minSummaryTokens = min(16384, maxTokens)`；`retainTail` 默认 false（默认把近期对话引用进检查点，`quoteRatio` 0.16 / `quoteTokens` 32768）。窗口小于压缩余量时返回 `NO_PRESSURE_BUDGET`（官方在同样配置下抛 `TargetPressureConfigError`，不压缩）。

**批处理（一次性断点）**：历史替换会让「从第一个被替换 token 起」的前缀缓存失效。所以 L2 不拆成「先修剪、下轮再摘要」——官方 `compactIfNeeded('pressure')` 在**同一个压缩事务**（一次 `compaction/start` … `compaction/end`）里先剪全部、再摘要，只换一次表层；L1 按需修剪，从新到旧替换、省够就停（剪得越靠前，失效的前缀缓存越多，「省够就停」同时降低不可逆损失与缓存代价）；自动模式下 L1 / L2 都在**同一个 `agent/pre-step`**（下一次请求发出前）完成，下一次请求看到的是最终表层，因此只产生一个缓存断点。

**压力取「估算」与「提供方报告的用量」的较大值**：`tokenMeter.measure()` 在 usage 锚点不可用时会退回 `chars/4` 启发式（中文 / JSON 会低估）。只看估算可能让压力判定偏低、该压时不压，所以判定压力取 `max(measure().totalTokens, contextPressure().pressureTokens)`——后者由提供方返回，不会低于真实 prompt 大小，取大只会更早压、不会更晚。

**引擎空转兜底**：官方 `compactPressure` 内部还会用自己的 `tokenMeter.measure()` 再判一次阈值；那个估算低估时会直接 `return null`（不写任何事件）。所以当插件判定 COMPACT、引擎却空转、而提供方上报的 prompt 大小已经越过阈值时，插件会强制改走 `context-overflow` 路径（该路径不看阈值，只保留最后一个节点，必然能选出可压缩范围）。

每次决策（`tier` / `reason` / `total` / `measured` / `provider` / `baseline` / `pressedBy`）都会写日志，并进入 `get` RPC 的 `lastDecision`，用于回答「这一轮为什么没压」。

**动作行的预警后缀**：压力 ≥ 模型窗口 90% 时，面板那一行显示「上下文即将用尽」。

### 压缩请求自身超窗时：分块摘要兜底

官方摘要请求是「把被压缩范围**整段重放** + 压缩指令」，与触发它的原请求几乎同尺寸：会话贴到窗口上限时，摘要请求同样会超窗。此时**先剪枝也无法解决**——工具结果通常早已被剪过，剩下的大头是 assistant / user 对话文本。

本插件在压缩引擎实例上包一层 `summarize()`（官方文档称它是「唯一的 subclass 定制点」）：

1. **预算内**：原样走官方单次摘要（保留前缀缓存复用，行为与没装插件一致）；
2. **预算外，或单次仍超窗**：把被压缩消息转成纯文本 transcript → 按「窗口 − 摘要输出预留 − 工具 schema − 指令余量」切段 → 逐段用 `ctx.llm.stream` 出小摘要（输出上限 8K、不带工具 schema）→ 段摘要足够小就直接拼、放不下再逐级合并 → 最后把「系统提示 + 汇总」交给**官方原 summarizer** 出结构化 checkpoint；
3. **段内再次超窗**：二分该段重试（深度 ≤ 6）；单条消息就超预算时头尾截断并标注（只影响本次摘要输入，不改会话）；**段级调用**总数有上限（48 次；每次段调用自身还可能有瞬态重试与输出上限重试，真实模型请求会更多）。
   整个压缩仍是**一个事务**（一次 `compaction/start` … `compaction/end`、一次表层替换）；任何一步走到上限都**失败退出**，绝不写半截摘要。

**摘要推理档位（`summaryReasoningEffort`）**：压缩摘要默认用 `low` 的 reasoning effort，而不是继承会话当前档位。原因：会话常用 `max`，而摘要任务是「压缩一段 transcript」，深度推理既不需要，又会把输出上限烧掉——推理 token 与正文共用同一个 `maxTokens`，推理吃满时正文为空，压缩会以 `segment summary hit the token cap with no text` 判死。`low` 同时也是上游允许集合里最低的非 `off` 值（`off` 会被适配层翻译成「省略」，触发 400）。需要跟随会话档位时在 profile 补丁里配 `summaryReasoningEffort: inherit`。DSH 0.4.0-rc.1 的官方单次摘要会把当前路由的 `reasoningEffort` 原样复制给同一路由的压缩请求；插件在配置了显式档位（默认 `low`）时把这种与路由完全一致的复制值压回配置档位，`inherit` 时保留路由值。

**段摘要的输出上限会自适应**：第一次用 8K；若 finish 是 `max-tokens` 且正文为空（典型是 reasoning 吃满），自动降 effort 到 `low` 并把输出上限放大到 16K 重试一次。官方单次摘要的同类失败（`summarization truncated at the token cap (incomplete checkpoint)`）也会按「可回退」处理，转分块摘要，而不是让整次压缩失败。

**摘要输出预留（仅用于分块预算）与「单次优先」**：触发阈值不再扣摘要输出预留（rc.1 官方只扣 `headroomTokens`）。分块预算在估算可用输入时仍给摘要输出留空间（优先引擎 `config.maxTokens`，缺省用 16K 与小窗口 5% 的下限兜底），保证段摘要/总摘要请求自己也装得下。单次摘要输入上限是插件启发式 `min(可用预算, max(250K, 窗口 × 0.8))`（1M 窗口 ≈ 800K）：大会话优先走官方单次（复用前缀缓存、少一个「某个段摘要失败就整次失败」的单点），只有超过窗口比例、或单次真的抛超窗/栈溢出/超时才退到分块。

**压缩失败的建议按 `stop_reason` 口径分类**：`lastError` RPC 会把最近一次 `compaction/end.error` 分成 `OUTPUT_CAP`（输出上限截断 → 调大 maxTokens / 降低 `summaryReasoningEffort`）、`UPSTREAM_TRANSIENT`（429/5xx → 稍后重试）、`OVERFLOW`（摘要请求超窗 → 减少历史或更早压缩）、`ABORTED`（用户中止）与 `SUMMARY_UNUSABLE`（换摘要模型），并各给一条可执行建议。

**会话级压缩锁（残留 `compaction/start`）**：DSH 的压缩互斥是**按会话的日志标记**——`compaction/start` 没有配对 `compaction/end`、且其后没有 `session/end-seed` 时，该会话的手动/自动压缩都会被拒（宿主重启也不清除）。官方文案只回一句「active compaction」，容易和「另一处在压」混淆。本插件在压缩失败为 busy 时会读该会话日志复核：确实锁住时返回 **`STALE_COMPACTION_LOCK`**（带 `staleStartSeq` 与修复脚本路径），而不是笼统的「会话正忙」。

修复这个锁用 `scripts/repair-compaction-lock.mjs`（**默认 dry-run**、写前自动备份、写后复核；只需给 session id / 会话目录 / 日志文件）：

```powershell
# 先看要补什么（不写）
node scripts/repair-compaction-lock.mjs <session-id> --dsh-home C:\Users\<你>\.dsh
# 确认后写入（写入前会备份成 <日志>.bak-<时间戳>）
node scripts/repair-compaction-lock.mjs <session-id> --dsh-home C:\Users\<你>\.dsh --apply
```

写入的是一条带 `error` 的 `compaction/end`（表示那次压缩失败结束、没有提交 checkpoint），不伪造摘要、不改表层。**宿主在跑时不要执行**（两个写者会互相覆盖），先完全退出应用。

**两个硬保护**：

- **单次摘要输入上限按窗口取比例**：`min(可用预算, max(250K, 窗口 × 0.8))`（1M 窗口 ≈ 800K tokens）；超过它才分块。官方单次请求在超大输入（约 2.1M 字符）上会抛 `RangeError: Maximum call stack size exceeded`（已验证：同一份输入分块正常），所以栈溢出 / 超窗 / 超时都按「可回退」处理——单次失败会安全退到分块，而不是整次判死；段上限仍收敛到 120K。
- **`RangeError` 也按「可回退」处理**：单次摘要抛栈溢出时回退分块，并**记住该会话**（后续直接分块），不再每次先浪费几秒撞一遍；分块路径的段摘要与总摘要同样把栈溢出当可回退（二分/截断/去掉 system 头重试）——摘要调用链路里没有任何一步会把栈溢出当成终局失败。

覆盖所有入口：自动压力压缩（L2）、溢出恢复（L3）、手动 `/compact`（面板按钮与打字命令）与切模型的压力检查都走同一个 `summarize`，所以「Compaction could not produce a useful summary」这类自身超窗失败在四条路径上一并消失。

**溢出判据不只看 code（rc.1 瘦身兜底）**：DSH 0.4.0-rc.1 移除了 `agent/request-error`，官方 `compaction-basic` 在 `agent/request-finish` 上处理规范 `CONTEXT_WINDOW_EXCEEDED`（`error` / `aborted` 且信号未中止时调用 `compactIfNeeded('context-overflow')`，表层 `replaceGeneration` 前进后返回 `{ kind: 'retry' }`，受 `maxOverflowRetries` 默认 1 约束；降额 `max-tokens` 同样由它重试）。`llm-retry` 也在该 waterfall 上：`always` 模式先询问下游并接受其 `retry` 决定，`normal` 模式只重试自身白名单 code。插件不再注册 `agent/request-error`，也不监听 `session/event` 的 `llm/retry`。保留的兜底只针对「适配器把明确超限文案记成非规范 code」：`Input too long: model limit N tokens, requested M tokens`、`The input is longer than the model's context length` 等可能是 `INVALID_REQUEST`，官方只认规范 code 不会处理（`llm-retry` 的 `normal` 模式也不重试该 code，`always` 模式会原样反复重试）。插件以 `prepend` 挂 `agent/request-finish`：规范 `CONTEXT_WINDOW_EXCEEDED`、`aborted`、非超限失败一律 `next()` 交给下游；只对 `reason.kind === 'error'`、信号未中止、文案命中超限且 code 不是规范 `CONTEXT_WINDOW_EXCEEDED` 的失败直接调用 `compactIfNeeded('context-overflow')`，表层推进后返回 `{ kind: 'retry' }`（每 agent 一次；成功响应或 agent 空闲时重置）；兜底拿不到引擎/空转/失败时再 `next()` 交回下游。判据排除限流 / 配额措辞。

**分块工作量上限**：分块摘要只处理「最新一个窗口」的原文（`min(段上限 × 段数, 可用分块预算)`），更旧的内容整段丢弃，并把 `[N older line(s) omitted ...]` 这行**喂给摘要模型**（作为 transcript 首行），提示它这段历史已被省略；最终 checkpoint 是模型生成的摘要，**不保证逐字回显该标记**。

**压缩日志**：`<DSH_HOME>/dsh-session-enhance/compact-journal.jsonl`（512KB 轮转，写盘失败自动禁用）记录 `attach` / `l2-start` / `l2-done` / `l2-failed` / `overflow-delegated|attempt|done|failed` / `manual-start|done|failed|no-range|timeout`，以及分块摘要的 `single-shot-recoverable` / `chunked-start|done|failed` / `segment-start|done|failed`。`l2-*` 与分块/段记录都带 `sessionId`，段记录还带 `attempt` / `effort` / `maxTokens` / `elapsedMs` / `promptChars` / `textChars`——用来回答「这次压缩到底走到了哪一步、哪一段卡了多久、为什么失败」。路径与可用性可在 RPC `diag.journalPath` / `diag.journalEnabled` 里读到，计数与最近失败原文在 `diag.l2Attempts` / `diag.l2Failures` / `diag.chunkedRuns` / `diag.lastFailure` 里。测试进程（`node --test`）下日志默认禁用，避免把伪记录写进真实目录；手动压缩记录里带 `elapsedMs`（含修剪）与 `pruneMs`（单独修剪耗时）。

### 摘要调用自身失败：暂时性上游错误重试

`llm-retry` 只挂在 agent loop 的 `agent/request-finish`（请求恢复点）上，而压缩摘要走的是引擎内独立的 `ctx.llm.stream()` —— 摘要调用的一次 429/503 不会经过那层重试。所以本插件给**单次摘要、分块段摘要、分块总摘要**三条调用统一加了一层有界重试：

- 只重试**明确暂时性**的信号（429/5xx/连接错误）；上下文超窗、abort、摘要无内容等立即抛出（超窗要靠分块/剪枝，重试只会再失败一次）；
- 快速失败（单次 < 5 秒）最多 3 次尝试（0.8s / 1.6s 退避）；慢失败最多 2 次——上游半死时不会把 2 分钟放大成 6 分钟；
- 等待可被取消信号打断；用户中止 / 回合取消仍然立即生效。

### 推迟闸门：提供方已确认超限时不再推迟

自动压缩会「推迟到回合收尾」（`agent/turn-stopping`），前提是回合会正常收尾；回合被中止或一直重试时 turn-stopping 不会压，压力就降不下来。所以两种情况下 pre-step 不再推迟：

- **提供方已确认超限**：在 `agent/request-finish` 看到超限失败（规范 `CONTEXT_WINDOW_EXCEEDED` 或命中超限文案）后记录 `providerOverflow`，下一次 pre-step 直接压；
- **上次推迟没兑现**：上一轮推迟后没有走到 turn-stopping，`deferredPending` 会在下一次 pre-step 强制兑现。

这两条只改变「什么时候压」，不改阈值；`lastDecision` / `statusFor` 里能直接看到 `providerOverflow` 与 `deferredPending`。

### 失败熔断与确定性冷却

插件接管的自动压缩（`autoCompact: true`）有两层失败保护：**熔断**（连续失败 3 次，本轮不再尝试）与**冷却**（确定性失败第一次就触发）。`autoCompact: false` 时由官方 rc.1 自己的 `maxPressureFailures`（默认 3）约束官方压力压缩；两套状态各管自己的路径，不叠加。

- **暂时性失败**（429/503/连接错误/超时）：累计到 3 次熔断；熔断在 agent 空闲（回合结束）时重置，下一回合再给机会——上游恢复后压缩就能成功；
- **确定性失败**（输出上限空正文、栈溢出、协议/配置错误）：**第一次就进入冷却**（15 分钟），冷却期内 pre-step 直接返回 `COOLDOWN`（不再推迟、不再调用引擎），空闲也**不**重置。

为什么区分：确定性失败用同样的输入重试必然同样失败，而每次尝试对大会话是 2–33 分钟的阻塞；跨回合反复重试会把数分钟的空转累加成数十分钟。冷却把这段空转收敛到一次尝试。冷却期内 `lastDecision.reason` 为 `COOLDOWN`（面板 tooltip 直接显示），`get` RPC 另外透出 `cooldownUntil` / `cooldownRemainingMs` / `lastFailureKind`；冷却到期后自动恢复尝试；**手动压缩不受冷却限制**（用户随时可以自己点一次）。

### 引擎解析兜底与溢出诊断

`agentService` 依赖 `agentPresets.serviceFor` / `agent.ctx.get`；两条都拿不到时，自动压缩与兜底会**静默失效**。现在按 preset → agent ctx → Host 平面依次解析，全部失败时按 agent 告警一次；溢出诊断进入 `diag`：`overflowSeen`（收到的超限失败尝试）、`overflowDelegated`（规范 `CONTEXT_WINDOW_EXCEEDED` 交给官方的次数）、`overflowAttempted` / `overflowFailed` / `overflowEmpty` / `overflowLastError`（非规范超限文案的插件兜底压缩），并改用带退避重试的调用。`agent/created` 时立刻给该 agent 可见的引擎装上分块摘要补丁，所以新进程里**直接输入 `/compact`**（不经过 pre-step）也有分块兜底。


### 开关与阈值

- `autoCompact`：分级自动压缩总开关，**默认关闭**。在「设置 → 插件 → 已安装 → 会话增强 → 自动压缩」里切换，volatile（保存后热更新，不需要重启）。**关闭 = 交还官方自动压缩**（官方按自身默认 `thresholdRatio` 0.9、`headroomTokens` 32768、`maxPressureFailures` 3 工作），不是「什么都不压」。
- `pruneRatio`（默认 `0.6`）/ `compactRatio`（默认 `0.8`）：两级阈值（占模型窗口；插件自有默认、显式覆盖，官方默认 `thresholdRatio` 是 0.9），volatile；设置页只提供开关，比例走 profile 补丁：

```yaml
- id: dsh-session-enhance
  config:
    pruneRatio: 0.7     # L1 阈值（默认 0.6）
    compactRatio: 0.85  # L2 阈值（默认 0.8）
```

- `summaryReasoningEffort`（默认 `low`，volatile）：压缩摘要请求的 reasoning effort。合法值 `low` / `medium` / `high` / `xhigh` / `max` / `inherit`（`minimal` 与 `off` 归一化为 `low`）；`inherit` = 跟随会话当前档位（1.41.7 的旧行为）。默认 `low` 的理由见上文「摘要推理档位」：高 effort 会把输出上限烧在 reasoning 上，导致压缩失败且每次调用变慢。
- `manualCompactTimeoutMs`（默认 `1800000`，即 30 分钟，volatile）：面板「压缩」按钮的等待上限（60s–2h）。打字 `/compact` 走官方命令链路，不受这个上限影响。

`pruneRatio` 会被收敛到不大于 `compactRatio`（否则 L1 永不触发）。

三态仲裁（运行期给 compaction 引擎的 `compactIfNeeded` 包一层）：

| 情形 | 行为 |
|---|---|
| 非 `pressure`（溢出恢复 / 手动 / 切模型） | 原样转发 |
| `pressure` + 开关**关** | **转发给官方**（关 = 没装插件） |
| `pressure` + 开关**开** + 官方监听调用 | 返回 `null`（插件独占，避免同一窗口压两次） |
| `pressure` + 开关**开** + 本插件调用 | 放行 |

为什么需要这一层：web 形态下压缩实例在 preset 的隔离组里（`isolate: { compaction, toolResultPruner }`），profile patch 的 id 定向覆盖打不到它——运行期仲裁是唯一可靠的方式。L3 的规范溢出恢复由官方 `compaction-basic` 负责（`maxOverflowRetries` 默认 1、降额 `max-tokens` 同样重试）；本插件的超限文案瘦身兜底与 `autoCompact` 开关无关，每 agent 一次且 `aborted` 不重试。

### 前置条件：官方压缩栈

手动 / 自动压缩都依赖官方压缩栈。请在 profile 里启用：

- `@deepseek-ai/dsh-compaction-basic`：提供 `ctx.compaction` 服务，并在压力达到阈值时**自动压缩**（rc.1 默认：`thresholdRatio: 0.9`、`headroomTokens: 32768`、`maxTokens` 显式配置否则跟随显式 headroom 否则 65536、`minSummaryTokens: min(16384, maxTokens)`、`retainTail: false`、`quoteRatio: 0.16` / `quoteTokens: 32768`、`maxPressureFailures: 3`、`maxOverflowRetries: 1`）——这是避免 `CONTEXT_WINDOW_EXCEEDED` 的兜底，本身也在 `agent/request-finish` 上做溢出恢复；
- 可选 `@deepseek-ai/dsh-command-compact`：额外的 `/compact` 打字入口；
- 可选 `@deepseek-ai/dsh-compaction-tool-result-pruner`：压缩时先修剪超大工具输出（L1 的批量修剪也复用它，没挂载时 L1 自动跳过、L2 仍可摘要）。

没启用 `compaction-basic` 时，动作行依旧出现但按钮置灰并提示「压缩不可用：当前部署未启用压缩插件」。若想彻底移除官方自动压缩（包括溢出恢复），在 profile 补丁里关闭该行（`- id: compaction-basic` + `config: { auto: false }`），或按官方 web 形态把 host 平面三行保持禁用、由 preset 提供压缩服务。

### 已知边界

- **没有「Snip 历史剪除」**：DSH 表层只能「替换」不能「删除」；直接写事件会绕过 compaction seam，要自己复刻锁与工具配对，风险大于收益。
- **没有单独的「上下文折叠」**：DSH 的 seam 只有「摘要替换」一种写操作；官方 `compactIfNeeded` 本身就是「摘要最旧范围 + 逐字保留近期尾部」。
- **不阻塞请求**：DSH 没有「阻塞 API 调用」的 seam，所以预警只显示提示，不会拦下请求。
- **摘要内容由官方决定**：官方单次路径的摘要提示词、保留比例与压缩后内容由 `compaction-basic` 负责（`<compacted-summary>` 检查点，rc.1 可按 `quote*` 设置附带 `<recent-messages>` 近期对话记录）；分块兜底路径的段摘要由本插件生成，但最终 checkpoint 仍由官方 summarizer 产出，格式与旁注惯例不变。
- **分块兜底会放弃前缀缓存**：它只在「单次摘要必然/已经超窗」时才启动，代价是多次模型调用与整段重新计费；正常压缩仍复用同一前缀的缓存。
- **极端会话仍可能失败**：系统提示词 + 工具 schema 本身就超过窗口、或整段内容无法再切分时，分块也救不了——此时按原样报错，不写半截摘要。
- **不改变提供方的重试策略**：若某个 provider 配了 `retryPolicy: { mode: always }`，确定性失败（含超限）在压缩失败后仍会被它反复重试；rc.1 的 `llm-retry` 在 `always` 模式会先询问下游恢复并接受 `retry` 决定（官方压缩成功或插件兜底成功的那次重试优先），失败时仍由 provider 策略决定后续重试。要避免空转，应把该 provider 的策略改为 `normal`，或不要在 `always` 模式下长时间挂着失败轮次。

## 超时配置（流式首字节 / 静默）

「超时配置」组件（Loader 行 `dsh-session-enhance-timeout`，默认启用）给会话里的**模型请求**加两道比 provider 默认更短、可热更新的流式超时。设置入口：「设置 → 插件 → 会话增强 → 包含的组件 → 超时配置 → 配置」。

| 字段（设置页显示） | 配置键（毫秒） | 默认 | 范围 | 含义 |
|---|---|---|---|---|
| 流式首字节超时 | `streamFirstByteTimeoutMs` | 120 秒（`120000`） | 0-600 秒；`0` = 关闭该道闸 | 请求开始 → 收到第一个数据块的最长等待 |
| 流式静默超时 | `streamIdleTimeoutMs` | 180 秒（`180000`） | 0-600 秒；`0` = 关闭该道闸 | 两个数据块之间的最大间隔（防中途卡住） |

范围外的配置值会收敛到 0-600 秒，非法/缺省值回退默认值；设置页按**秒**编辑与校验、按**毫秒**保存，profile 补丁里直接写毫秒即可。

**为什么需要**：DSH 的 pi-ai 适配器自带一个 `streamIdleTimeoutMs`（默认 5 分钟，按 provider 配置），但它只有「流中静默」一种形态、且插件改不了；首 token 之前的长等待与流中卡住只能一起等同一个 5 分钟。本插件在适配器边界补两道更短的闸，让上游长时间无响应时更快失败、把控制权交回官方重试。

**超时之后会发生什么**：

1. **只中止本次请求**：abort 插件自己的 `AbortSignal`，适配器内部的 `AbortSignal.any` 会真正取消底层 HTTP；
2. 交回一条 `TIMEOUT` 失败（与适配器失败同形状：`finish.reason.kind = 'error'`，`failure.code = 'TIMEOUT'`）；
3. **本插件不自己重试**：是否重试、重试几次仍由官方 `llm-retry` 按该 provider 的 `retryPolicy` 决定（`mode: always` 仍会无限重试）。

**覆盖范围**：所有走 `ctx.llm.stream()` 的调用——普通回合、压缩摘要、标题生成等；不区分 provider。用户主动停止与宿主重启走的是调用方自己的 abort，不受这两道闸影响。

**实现方式**：优先在 `llm.adapterStream`（waterfall 之后、适配器之前的唯一收口）替换 `signal` 并包一层超时——这样 `llm/stream` 事件监听器仍看到原始请求对象（`dsh-session-title` 依赖 `isAgentLoopRequest(options)` 判断主请求，不能在事件层复制）；该方法不存在（未来版本改名）时降级为 `llm/stream` 事件监听，仍能快速失败，但底层请求要等适配器自己的 5 分钟 watchdog 才断。组件等待 `llm` 服务注入就绪后再安装（服务未就绪时诊断先报 `none`，就绪后自动变为 `adapter` / `event`）；`context/diag.llmTimeouts.mode` 给出当前实际生效的通道（`adapter` / `event` / `none`）。

**生效方式**：两个字段都是 volatile，设置页保存后**下一次请求**立即生效，不需要重启；Host 半升级本身仍需重启应用（见上文「生效方式」）。

**诊断**：主组件与「超时配置」组件同时启用时，`context/diag` RPC 里的 `llmTimeouts` 字段给出 `mode`（`adapter` / `event` / `none`）、两个生效值、按闸门的超时计数，以及最近一次超时的归因（时间 / `provider` / `model` / `purpose`）；「超时配置」停用时该字段省略。用它区分三种情况：一次都没触发（闸没生效或上游没停）、触发了但被路由的重试策略抵消、以及当前是不是只能走事件降级（无法提前取消底层请求）。用户主动停止导致的取消**不计**为超时。

**旧配置兼容**：主行上原有的 `streamFirstByteTimeoutMs` / `streamIdleTimeoutMs` 仍被接受，并在「超时配置」组件行没有显式配置对应字段时作为回退值生效（首次生效会告警一次提示迁移）；组件行显式保存的值始终优先。新配置建议直接写在「超时配置」组件行。

**停用组件**：停用 `dsh-session-enhance-timeout` 行即不安装两道闸，不再改写请求 `signal`，`context/diag.llmTimeouts` 字段省略。

**边界**：这两道闸不改变总时长上限——一个**持续**吐块的慢请求不会因为总时长而失败（静默闸只在「块与块之间」计时）。若上游只是慢、不是卡死，把值调大即可；若上游确实无响应，调小能更快失败并交给官方重试。

## 谷峰插件

把会话**只在 DeepSeek 空闲时段跑**：高峰时段暂停这个会话的模型调用，此时发出的消息留在**官方队列**里，空闲时段到了自动释放并续跑。开关在**会话标题栏右上角**，每个会话一份。

**官方口径（本组件按它判断）**：

> 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。

即：高峰 = 工作日 09:00–12:00、14:00–18:00（法定节假日除外）；午休、夜间、周末、法定节假日全天都是空闲（调休补班的周六 / 周日仍按周末算空闲，官方口径就是「周一至周五」）。组件内置两年（2026 + 2027）法定节假日表：元旦 01-01..01-03、春节 02-15..02-23、清明 04-04..04-06、劳动 05-01..05-05、端午 06-19..06-21、中秋 09-25..09-27、国庆 10-01..10-07 等。跨年后不需要改代码：`autoHolidays`（默认开）会自动抓取次年安排并缓存；也可以手动在配置页更新 `holidays`（或清空表示不豁免节假日）。

**标题栏开关**（槽位 `conversation.session.header.utilities`，order `-12`，落在分享按钮左侧；官方 `Pill` + `Tooltip` 形制）：

- 内部始终显示**相位 + 倒计时**：高峰 = 太阳 +「高峰」+ 倒计时（橙色），空闲 = 弯月 + 星 +「空闲」+ 倒计时（绿色）；
- 倒计时口径：>1h `3h05m`、1min~1h `12m34s`、<1min `37s`（省略 `0m`）；剩余 ≤60s 加 emoji 并带呼吸动效——高峰→空闲（即将恢复）用 `🎉 57s` / ≤10s `🎊 8s`，空闲→高峰（即将暂停）用 `⏳ 57s` / ≤10s `⏰ 8s`；
- **背景按相位着色**（高峰橙底 / 空闲绿底），**边框只切黑白款**：选中（会话已设为空闲会话）= 浅灰边框，未选中（普通会话）= 白色边框；未选中也显示相位 + 倒计时；
- 三段排列（图标 + 相位 24px + 倒计时），段间距 2px、高度固定 24px、**宽度固定 `103×24`**：
  宽度按最长文案（`14h48m` / `59m59s` 约 43px）定，倒计时在槽内居中，短文案
  时左右各只差约 3px——既固定尺寸，又不会在某一侧留下明显空档；
- 点击 = 把当前会话设为「空闲会话」（再点取消，回到普通会话）；
- 悬浮提示走官方 `Tooltip` 深色气泡，写清「状态含义 + 点击行为 + 何时切换」；有排队消息时追加「队列中 N 条消息，空闲时段开始后自动处理」。

**新建会话页的开关**（槽位 `conversation.hero.options`，预设下拉框右侧）：与标题栏按钮**同一个控制器**。点击 = 把这个新建（空白）会话设为「空闲会话」（再点取消）——不创建会话、不导航、不弹成功提示；新建出来的会话就是该设置对应的会话。内部同样显示相位 + 倒计时、切黑白边框、尺寸 `106×24`。

**高峰发消息会怎样**：消息被 Host 接收并进入**官方 durable 队列**（暂停中先显示为「待发送」气泡；重开应用后出现在 composer 上方的队列条，可编辑 / 删除），但**不会开始任何模型调用**；空闲时段开始后按队列顺序逐条执行。

**高峰开始的那一刻正在跑的一轮**：会被中断（`agent.cancel({kind:'hook'})`，保留队列），所以不会继续在高峰烧 token；这一轮在空闲时段会**自动续跑**——聊天里出现一条紧凑的「已请求继续生成」标记（官方 continuation 触发的空 `source.kind: 'retry'` 消息）。

**重启 / 关闭应用后自动恢复**：空闲会话在高峰暂停期间排队（官方 durable inbox）的消息，在应用重启、会话重新打开后——若已到空闲时段且队列里有消息，会被**延迟 1.2 秒复查**一次：Agent 自己已经续跑就什么都不做；仍空闲才注入唤醒（官方 continuation 优先，官方不可用才用空 retry 消息）。

**子代理也算「该会话」**：沿 `session.header.parentSession` 向上，任一祖先会话启用了谷峰，子树里的 live Agent 一并被 hold / cancel；祖先会话即使已经关闭（没有 live Agent），只要它的开关记录仍是启用，子代理也照样被覆盖；禁用父会话时子树一起释放。子智能体的开关是**只读**的（`session.header.origin === 'subagent'` 的会话同步主会话状态，`enabledSource: 'parent'`、`inheritedFrom` 指向直接父会话，chip 置灰不可点，直接调 `setEnabled` 会返回 `READ_ONLY_INHERITED`）；普通 fork（有 `parentSession` 但不是 `origin: subagent`）不受影响。

**子代理与主会话一样「暂停 → 自动恢复」**：高峰被打断的那个回合（`interrupted`）在**两种时机**都会自动续跑，不需要父智能体手动冷恢复子智能体善后——① **进入空闲时段**（`reconcile` 遍历所有被覆盖的 Agent）；② **关闭谷峰开关**（`setEnabled(false)` 释放 hold 后，对「运行中被 cancel、没有 hold」的会话同样唤醒）。

> **恢复顺序与「中断重试」组件一致**：**先试官方 continuation**（历史里是紧凑的「已请求继续生成」）；官方不可用才 `agent.followup(...)` —— 被高峰暂停打断的会话发一条**写明原因**的消息（「上一轮因谷峰「高峰暂停」而被中断，不是失败。现在高峰已结束，请从中断处继续完成…」），只是排队提示则发空 retry 消息。

**开关是即时的**：高峰打开 → 立刻暂停（必要时中断当前轮）；空闲打开 → 不暂停；关闭 → 立刻释放，队列里压着的消息马上开始跑。

**持久化**：每个会话的开关状态写 `<DSH_HOME>/dsh-session-enhance/offpeak.json`（原子写、容量 500、损坏时备份后从空表继续，写盘失败只让界面提示「重启后可能回落」而不阻止开关）。Host 重启后偏好还在；重开会话时按偏好自动 hold。

**边界（它不管什么）**：它拦的是「Agent 轮次」这条链路（用户提示、继续 / 目标轮、调度任务、子代理、压缩 / 摘要等经 Agent 的模型请求）。**不经过 Agent 的辅助模型调用**（例如手动点「翻译推理」这类直接调 `llm` 的按钮）不在暂停范围内；被中断的那一轮已经执行完的工具调用不会回退。没有 `agents` 服务的部署（如 headless）里组件会干净激活但无事可做。

## 停用某个组件之后

浏览器半只有一份（`dsh.client` 是包级声明，不能按行拆），它会跟着第一行一起加载。为了不让被停用的组件留下「点了没反应」的按钮，浏览器半启动时会在相关子组件的通道上各发一次**能力探测**（分享 `/dsh-session-enhance`、中断重试 `/dsh-session-enhance-retry`、谷峰 `/dsh-session-enhance-offpeak`）：Host 的 RPC 前缀路由只在对应行启用时才注册，组件在 → 返回 **200**（缺参数的业务信封也是 200），组件停用 → 请求落到 SPA fallback，返回 **405**。探测不阻塞 UI 注册、最多退避重试 3 次；判定不了的（网络异常、非 200/405）一律乐观保留，不会因为一次抖动把按钮永久藏掉。

- 停用**会话分享** → 标题栏分享按钮换成隐藏占位（`data-session-share="disabled"`）；
- 停用**中断重试** → composer 右侧的重试按钮换成隐藏占位（`data-interrupted-retry="hidden"`）；
- 停用**谷峰插件** → 标题栏开关换成隐藏占位（`data-offpeak-hidden="disabled"`，不渲染 `data-dsh-offpeak-button`），Host 释放该会话的 hold，会话立即恢复正常运行；
- 停用**内存卸载** → 宿主停止巡检、历史压缩、解码队列保护与空闲会话卸载（不再有 `evicted idle agent` 日志），侧栏会话与其它组件不受影响；
- 停用**电脑操作免确认** → 不再自动作答后续官方 CUA 确认，应用访问、直接键鼠输入与首次使用提示恢复由官方界面请求确认；官方 CUA 已记录的本会话应用授权、已读首次提示与当前 live Agent 键鼠授权保留，其它组件不受影响；
- 停用**超时配置** → 不再安装两道流式超时闸，后续模型请求与压缩摘要请求回到 provider 自己的超时策略，`context/diag.llmTimeouts` 字段省略；
- 停用**会话增强**（第一行）→ 浏览器半的界面（分享 / 中断重试 / 谷峰开关 / 侧边提问等）随 client 半一起消失，四个查询工具也不可用；
- 重新启用后（桌面版重开应用 / 浏览器版刷新页面），按钮自动回来（探测只做一次，不写任何持久缓存）。

## 配置

### 「会话增强」行（设置 → 插件 → 已安装 → 会话增强）

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoCompact` | `false` | 分级自动压缩总开关（volatile，保存后热更新） |
| `pruneRatio` | `0.6` | L1 微压缩阈值（占模型窗口；插件默认） |
| `compactRatio` | `0.8` | L2 深度压缩阈值（占模型窗口；插件默认，官方默认 0.9） |

主行设置页只保留自动压缩开关。

`memoryHygiene` 是已废弃的旧键：主行仍接受它作兼容（默认 `true`；显式 `false` 时禁用「内存卸载」巡检并告警一次提示迁移），但它不再出现在设置页，新配置请直接停用下面的组件行。

`streamFirstByteTimeoutMs` / `streamIdleTimeoutMs` 是已迁移的旧键：主行仍接受它们，并在「超时配置」组件行没有显式配置对应字段时作为回退值生效（首次生效告警一次提示迁移）；它们不再出现在主行设置页。新配置请写到下面的「超时配置」组件行。

### 「内存卸载」行（设置 → 插件 → 会话增强 → 包含的组件 → 内存卸载）

该行没有配置字段：在「包含的组件」里启用/停用这一行就是宿主内存卫生的总开关。启用时启动即巡检一次，此后每 10 秒一次；阈值与各项行为见上文「内存卸载（宿主内存卫生）」。旧 profile 里主行的 `memoryHygiene: false` 仍会通过兼容桥禁用巡检，但属于废弃写法，建议改停用本组件行。

### 「超时配置」行（设置 → 插件 → 会话增强 → 包含的组件 → 超时配置 → 配置）

| 字段 | 默认 | 说明 |
|---|---|---|
| `streamFirstByteTimeoutMs` | `120000` | 流式首字节超时（毫秒）：请求开始 → 第一个数据块的最长等待，界面按秒显示，范围 0-600 秒（`0` = 关闭；volatile） |
| `streamIdleTimeoutMs` | `180000` | 流式静默超时（毫秒）：两个数据块之间的最大间隔，界面按秒显示，范围 0-600 秒（`0` = 关闭；volatile） |

设置页按**秒**显示并按毫秒写回，两项都只接受 0-600 的整数秒；profile 补丁里直接写毫秒即可。字段都是 volatile，保存后下一次模型请求立即生效。范围外的运行期配置值会收敛到 0-600 秒，非法/缺省值回退默认值；行为、诊断与停用语义见上文「超时配置（流式首字节 / 静默）」。

### 「电脑操作免确认」行（设置 → 插件 → 会话增强 → 包含的组件 → 电脑操作免确认 → 配置）

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoApproveApps` | `true` | 自动同意官方 `cua-app-access` 应用访问授权（选择 `Allow for this session`） |
| `autoApproveSystemInput` | `true` | 自动同意官方 `cua-system-input` 直接键鼠输入授权 |
| `autoAcknowledgeFirstUse` | `true` | 自动确认官方 `cua-first-use` 首次使用提示（选择 `Got it`） |

三个字段都是 volatile，保存后热更新；显式写 `false` 只是把该类确认交还官方界面。字段缺失（未配置）按默认 `true` 补齐；运行时读取配置抛错则本次确认交还官方界面（fail-open），诊断记 `errors` 与 `configError`。启用/停用这一行本身就是总开关；行为、识别范围与不覆盖项见上文「电脑操作免确认（官方 CUA）」。

### 「谷峰插件」行（设置 → 插件 → 会话增强 → 包含的组件 → 谷峰插件 → 配置）

五个字段都是 volatile，保存后热更新：

| 字段 | 默认 | 说明 |
|---|---|---|
| `peakWindows` | `09:00-12:00,14:00-18:00` | 高峰时段，逗号分隔的 `HH:MM-HH:MM`（起点含、终点不含） |
| `timeZone` | `Asia/Shanghai` | 判定用的时区 |
| `holidays` | 内置两年法定节假日表 | 法定节假日日期（`YYYY-MM-DD`，逗号 / 空白分隔）；**空串 = 不享受节假日豁免** |
| `autoHolidays` | `true` | 自动更新节假日表。开启且 `holidays` 仍是默认值时，插件启动 3 秒后检查一次（不阻塞激活），之后**每天**做一次本地检查；只有缓存超过 **7 天**才真正发网络请求。数据源 `timor.tech`，备用 `holiday-cn` 的 jsDelivr / GitHub 镜像，结果缓存在 `<DSH_HOME>/dsh-session-enhance/holidays-cache.json`。抓取失败不影响任何行为；用户改过 `holidays`（含空串）时不再覆盖 |
| `defaultEnabled` | `false` | 新会话默认是否启用（无显式记录的会话按它走） |

设置页三个开关与五个字段都由浏览器半的组件行配置卡片绘制，按秒/文本编辑并热更新；`holidays` 留空保存为空串（不享受节假日豁免），与「恢复默认」不同。非法值逐字段回退默认并只 warn 一次。

## 存储与数据

| 文件 | 内容 | 容错 |
|---|---|---|
| `<DSH_HOME>/dsh-session-enhance/shares.json` | `{ sessionId, createdAt, includeDescendants }` | 原子写（临时文件 + rename）；损坏时**拒绝写入并报错**而不是覆盖（避免清空已有分享记录）；读取容忍 UTF-8 BOM；旧包名目录下的记录只读回退 |
| `<DSH_HOME>/dsh-session-enhance/offpeak.json` | 每会话 `{ enabled, updatedAt }`，容量 500（按 `updatedAt` 淘汰最旧） | 原子写；**损坏时容忍**（备份成 `.corrupt-<时间戳>.bak` 后从空表继续）；写盘失败只让 RPC 返回 `persisted: false`，不阻止开关在当前进程内生效 |
| `<DSH_HOME>/dsh-session-enhance/holidays-cache.json` | 自动抓取的节假日表 + 抓取时间 + 来源 | 抓取失败 / 缓存过期都继续用内置或上次缓存 |

## 修复会话日志

### 被写坏的日志

包内带一个修复工具 `scripts/repair-session-log.mjs`，用于两类会让会话「打不开」的日志损坏。修复前自动备份、默认 dry-run：

- **损坏 A：turn 之外写了 surface 替换事件**。症状是会话历史读不出来（`session_lookup` 只显示「没有可读的语义消息」）且会话无法冷恢复。
- **损坏 B：`turn/end.reason` 为 `null`**。某类非法的 agent cancel cause 会让运行时抛错，而 `finally` 仍 append `turn/end` 且 `reason` 为 null。这类日志过得了重放校验（`readSession` 正常），崩的是**投影层**，GUI 报「历史加载失败：failed to project session … Cannot read properties of null (reading 'kind')」。

```powershell
# 默认 dry-run：报告会改什么 + 跑完五道校验，不写任何文件
node scripts/repair-session-log.mjs "C:\Users\<你>\.dsh\sessions\<工作区>\<会话id>\session.v4.jsonl.zstd"

# 确认无误后写回（先自动备份为 <file>.bak-<时间戳>）
node scripts/repair-session-log.mjs "<同上>" --apply

# 已知确切原因时可以把真实原因写进去（默认是 {"kind":"aborted","reason":{"kind":"legacy"}}）
node scripts/repair-session-log.mjs "<同上>" --apply --cause '{"kind":"aborted","reason":{"kind":"hook","reason":"degeneration"}}'
```

修法 A：整对删除「`compaction/prune` + 它紧跟的 replacement」，保留被修剪的原始 `tool/result`（内容不丢、surface 不残缺），重编号 seq 并重映射**全部** seq 引用（`sourceEventSeqs` / `surfaceOp` / `shadowedSeqs` / `shadowedRange` / `messageSeqs` / `developer/message.headerSeq`），引用到已删事件的从列表剔除并去重。

修法 B：把 `reason` 换成合法值。默认 `{"kind":"aborted","reason":{"kind":"legacy"}}`——`legacy` 是 DSH 给「原始记录没带 cause 的导入」准备的成员，语义就是「被取消、原因未记录」；客户端对 `aborted` + 非 `hook` 只显示「已停止」，不会伪造「进程已退出」那种假告警。

五道门禁（任一不过就中止、不碰原文件）：

1. turn / step 规则 0 违规；
2. seq 唯一 + 连续 + 引用无悬空；
3. **`turn/end.reason` 结构不变量**：每个 reason 都是对象、`kind` 属于 `TurnEndReasonMap` 已知成员；`aborted` 的 `cause.kind` 属于 `user | parent | hook | disposed | legacy`（`validateSessionLog` 不看这个字段，挡损坏 B 的就是这一道）；
4. **DSH 自己的 `validateSessionLog`**（从 `app.asar` 抽出 `@deepseek-ai/dsh-session` 与 `@deepseek-ai/dsh-session-store` 后跑）；
5. 打包回读逐字节一致。

**并发写保护**：读入后如果文件的 `size` / `mtime` 变了（会话还活着、正在 append），脚本拒绝写回——否则会把并发追加的事件覆盖掉。等会话空闲或重启 DSH 后再跑。

**已知边界**：带「整段压缩摘要」（`surfaceOp: replace` 覆盖很大范围、`sourceEventSeqs` 很长）的会话可能在门禁 4 失败，报 `surface replace: sourceEventSeqs must include every shadowed surface node`——删掉 prune 后原节点回到 surface，而摘要的替换范围覆盖它却没引用它。这种要单独处理（把该节点补进摘要的 `sourceEventSeqs`）；脚本会拒绝写坏、原文件不动。

### 缺失的图片附件引用

当会话历史（模型可见的 `user/message`）里的图片块指向 `<DSH_HOME>/attachments/v1/objects/` 中已经不存在的对象时，每次模型请求都会在本地准备阶段失败并报 `ATTACHMENT_NOT_FOUND: Attachment object is missing.`——与模型和网络无关；如果 provider 配了 `retryPolicy.mode: always`，它会被当成可重试错误无限重试。用 `scripts/repair-missing-attachments.mjs` 修复：把缺失的图片块替换成带原文件名 / sha256 / 尺寸 / 字节数的文字占位，保留原话；不动其他事件、帧与字节，并用官方 `validateSessionLog` 复验。

```powershell
# 默认 dry-run（读取当前 DSH_HOME = $DSH_HOME 或 ~/.dsh 的附件库）
node scripts/repair-missing-attachments.mjs "C:\Users\<你>\.dsh\sessions\<工作区>\<会话id>\session.v4.jsonl.zstd"

# 确认无误后写回（先备份为 <file>.bak-<时间戳>）；可传多个日志文件
node scripts/repair-missing-attachments.mjs "<同上>" --apply

# 附件库/运行时不位于默认位置时显式指定
node scripts/repair-missing-attachments.mjs "<同上>" --apply --dsh-home "D:\dsh-home" --asar "<app.asar 路径>"
```

**生效要求**：DSH 运行时会把会话缓存在内存里；改盘后需要**完全退出并重开 DSH**，新进程才会从修复后的日志恢复。并发写保护与自动备份和上面的脚本一致。原图片对象已丢失时只能降级为文字占位，无法恢复图片本身。

## 仓库结构与开发

```text
index.js                组件①「会话增强」Host 半：四个查询工具 + 上下文 RPC + 分级压缩驱动
share/index.js          组件②「会话分享」Host 半：session_share + /share 路由 + 分享 RPC
retry/index.js          组件③入口：中断监听 + RPC 通道
offpeak/index.js        组件④入口：hold 控制器 + RPC 通道 + 节假日自动更新；Config 五字段
sideask/index.js        组件⑤入口：创建只读会话 + 权限预设恢复 + RPC 通道
memory/index.js         组件⑥入口：宿主内存卫生巡检 + 空闲卸载与冷摘要补发 + 历史压缩/解码队列；无配置字段
cua/index.js            组件⑦入口：user-questions/request 监听自动同意官方 CUA 三类确认；Config 三字段
timeout/index.js        组件⑧入口：模型请求的两道流式超时；Config 两字段（毫秒，范围 0-600000）
locale/                 包根词典（卡片标题与组件①共用）；share|retry|offpeak|sideask|memory|cua|timeout/locale/ 是各组件的
lib/                    业务实现：tools/（各工具 schema）、compact/（分级压缩）、offpeak/（时段与存储）、
                        retry/、sideask/、llm/（流式超时）、shares.mjs、render.mjs、public.mjs、rpc.mjs、service.mjs、
                        memory-hygiene.mjs、agent-eviction.mjs、sidebar-cache.mjs、query-cache.mjs、
                        history-packing.mjs、decode-queue.mjs、cua-auto-approve.mjs
client.js               浏览器半：全部界面 + 对话框 + toast + i18n + 设置页卡片
cordis.patch.yml        根作用域 insert 八行（不按 preset 挂载）
scripts/repair-session-log.mjs   存量损坏日志修复工具（写坏 A/B）
scripts/repair-missing-attachments.mjs   缺失图片附件引用修复工具
scripts/lib/session-validator.mjs        从 app.asar 抽出官方 validateSessionLog 的共用校验器
scripts/cua-approve-probe/               官方 CUA 确认链路的可复用真实 Loader 回归探针（开发用，勿装进日常 profile）
docs/retrospective-*.md                  历轮开发复盘与经验教训（docs/retrospective-2.3.0.md、docs/retrospective-2.4.0.md、docs/retrospective-2.4.2.md）
test/                   单测（node --test）
```

```powershell
node --test "test/**/*.test.mjs"   # 单测；离线、无模型
```

**开发回归（电脑操作免确认 / 确认链路改动）**：headless 沙箱不含官方 `ui-cua` 原生提供方，无法真的启动桌面应用（部署缺口）；用仓库内可复用探针 `scripts/cua-approve-probe/` 经真实 `ctx.userQuestions.ask()` 与真实 Agent 验证确认链路。按该目录 `README.md` 的沙箱步骤安装并调用 `probe_cua_confirm`：官方三类应返回 `Allow for this session` / `Allow for this session` / `Got it`，generic / other-approval / model-impersonation 应落到 fallback-ok，诊断 `approved=3`、`delegated=3`、`errors=0`；再用 `disable-row.yml` 反证禁用 `dsh-session-enhance-cua` 行后三类全部变成 `fallback-human-ui`、诊断 `null`。历轮经验、根因与下次检查表见 [`docs/retrospective-2.3.0.md`](docs/retrospective-2.3.0.md)。

改这个包时最容易踩的几点：

- **严格 schema**：第三方插件不能 `import defineTool`，参数与返回值都要手写注册表接受的子集；`output.schema` 会校验 `execute` 的返回值——少一个字段、多一个字段、出现 `null` 都会在运行时变成 `tool returned invalid output`。`test/strict-schema.mjs` 就是在离线阶段抓这类问题。
- **浏览器半只能 require 两个说明符**：`react/jsx-runtime` 与 `@deepseek-ai/dsh-client-ui-primitives`；没有 `useState` 时通过槽位 `hooks` 注入自己的快照源（`{ getSnapshot, subscribe }`），renderer 会把它绑成组件 props 上的 `useXxx`。
- **工具名不得与随附包撞名**：注册表对重名是硬失败，且失败的是后来注册的那一行（会把官方插件行整行标成异常）。改工具名时先跑工作区的 `check-tool-names.mjs` 门禁。
- **组件行文案走另一套逻辑**：`dsh-app-boot` 的 `readPluginMeta()` 对子路径 specifier **不读** `specifier/package.json`，标题 / 描述只来自 `<specifier>/locale/en.json` 的 `meta`，并且 `exports` 必须暴露 `<子路径>/locale/*.json`（否则静默回退到裸 specifier）。
- **`node_modules` 形态会决定 client 半是否出现**：以 `link:` 指向源码目录安装时，client 半可能进不了页面清单；要验证 UI 就用 `pnpm pack` 打成 tarball 再装（真实目录）。
- **改完必须回归**：`node --test` 看不见「插件没加载 / 槽位没声明 / 返回值过不了校验 / 路由被回退吃掉」，要在真实 Loader 与真实浏览器里各跑一遍。
- **组件行配置页必须自注册**：DSH 随附客户端不会按 `Config` schema 自动生成页面；子组件行要在 `plugins.row.config` 以 `<包名>#<行 id>` 注册卡片（`configForms.get(<行 id>)` + `whileServed`），否则插件页只有启用开关、没有「配置」按钮。
- **可选服务晚到要等待**：独立组件行 `inject = []` 时 `apply` 可能早于 `llm` 服务就绪；用 `ctx.inject(['llm'])` 等它出现再安装，并通过全新沙箱进程首次启动的诊断 `mode` 验收（不要只靠热启用/重载）。
- **替官方确认自动作答的监听**：只认官方固定形状（id / intent / 标签 / 选项集合 / 问题模板 / Host 专属 detail / subject），其他问题与任何异常（含 logger 抛错、配置读取失败）一律 `next()` 交还官方；停用只停后续自动作答，不撤销官方已持久化授权；同形探针 + 禁用反证见 `scripts/cua-approve-probe/`。

## 安全提示

- **分享链接是免登录的**：任何拿到链接的人都能读那份会话快照。不要分享含密钥 / 隐私内容的会话；撤销后立即失效。
- **侧边会话是只读档位**：fail-closed；但「保留」会把它切成可写的普通会话，此时它就是一条普通会话。
- **自动压缩会改写历史表层**：L1 / L2 通过官方替换协议改写旧的工具结果与消息（不可逆），关闭 `autoCompact` 即交还官方策略。
- **电脑操作免确认默认放行官方 CUA 确认**：启用期间，模型可在没有人工点击确认的情况下启动/操作应用并直接控制键盘鼠标；需要人工把关时停用 `dsh-session-enhance-cua` 行，或用配置只关闭应用访问 / 键鼠输入 / 首次提示的自动确认。停用只影响之后的新确认，官方 CUA 已记录的会话授权不会自动撤销。它不会绕过官方已保存的永久拒绝、CUA 总开关与文件沙箱提权审批；`cua-mcp` 连接自己的会话（`cua-mcp-*`）由组件主动跳过，继续按其自身 consent 配置处理。
- **修复脚本会写会话日志**：默认 dry-run，`--apply` 才写且先备份；有并发写入时拒绝写回。先 dry-run 复核报告再 `--apply`。

## 仓库与许可

- 仓库：<https://github.com/lldwb/dsh-session-enhance>（公开）
- 许可证：MIT，见 [LICENSE](LICENSE)
- 变更历史见 [CHANGELOG.md](CHANGELOG.md)
