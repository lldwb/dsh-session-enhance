# 2.4.0 / 2.4.1 复盘：独立组件行的三个盲区

本轮把「模型请求的两道流式超时」从主行拆成独立组件（2.4.0），随后在真实 Loader 里发现并修复了两类只有运行态才会暴露的问题（2.4.1）。下面按「现象 → 根因 → 正确做法 → 反例」记录。

## 1. 可选服务晚到：`ctx.get()` 的一次性判定会把能力永久判死

- **现象**：`timeout` 组件行 `inject = []`，`apply` 里立刻用 `ctx.get('llm')` 判断 `llm.adapterStream` 是否存在。mock 单测全绿，但全新 web 沙箱首次启动时 `context/diag.llmTimeouts.mode` 是 `none`——`llm` 服务尚未提供，闭包把 `mode='none'` 固定下来；后来通过 UI 重新启用 bundle 触发 HMR 才变成 `adapter`，掩盖了冷启动缺陷。
- **根因**：`inject = []` 的独立组件行与其它行的启动顺序没有保证；`ctx.get('llm')` 在 `apply` 时读到的是一次快照。把「现在还没有」当成「永远没有」。
- **正确做法**：需要可选/可能晚到的服务时，用 `ctx.inject(['llm'], (llmCtx) => { ... })` 等它提供后再安装，并在回调里用 `llmCtx.effect` 绑定释放；诊断 `mode` 随安装结果更新，服务移除时恢复。单测必须覆盖「初始 `none` → 注入回调后 `adapter` → 释放还原」；真实 Loader 必须在**全新进程**（不是热启用/重载后）取首次诊断，看到 `mode='adapter'` 才算通过。
- **反例**：在 `apply` 里一次性 `const llm = ctx.get('llm')` 判定能力不存在；在 `ctx.inject` 回调里也不注册清理；只测 mock；只看热重启用后的 `mode`；看到首次 `none` 就改配置或直接宣布沙箱环境不支持。

## 2. 组件行配置页没有自动生成：必须显式注册 `plugins.row.config`

- **现象**：拆分后 `timeout` 行在插件页有「配置」按钮，但同包的 `cua`、`offpeak` 行虽然声明了加 `.volatile()` 的 `Config`、README 也写着设置页可配，插件页却只有启用开关、没有「配置」入口——`plugins.row.config` 槽位从未为它们注册；`autoGenerate` 只是 Host 侧的元数据，随附客户端没有消费它的自动表单。
- **根因**：把「`Config` + `.volatile()` 产生设置命名空间」误当成「客户端会自动渲染配置页」；也把主行的 `plugins.bundle.config` 与子组件行的 `plugins.row.config` 混为一谈。
- **正确做法**：子组件行在 client 半注册 `plugins.row.config`，key 为 `<包名>#<行 id>`，用 `configForms.get(<行 id>)` 建 `SettingsFormModel`，用 `configForms.whileServed([<行 id>])` 控制挂载；卡片按 `view: 'summary' | 'page'` 实现；Host 行停用后卡片自动撤下。本包为 `timeout`、`cua`、`offpeak` 都注册了卡片，并在 `test/row-config.test.mjs` 锁住「Host Config 字段 ↔ 客户端字符串」与槽位 key。真实插件页要点开每行的「配置」并截图。
- **反例**：只写 `Config` 就宣称「设置页可配」；把子组件卡片注册到 `plugins.item`（被官方占用）；`whileServed` 用了包名或错误命名空间；只测 `apply` 没在真实插件页看到「配置」按钮。

## 3. 旧值配置兼容：`fiber.rawConfig` 在无配置行上是 `undefined`

- **现象**：旧 profile 主行的 `streamFirstByteTimeoutMs` / `streamIdleTimeoutMs` 应作为回退；判定「组件行是否显式配置」初版把 `rawConfig` 非对象当成显式，于是无配置的组件行永远走自己的默认值，旧主行值被忽略。
- **根因**：把「没有配置对象」与「配置对象里没有这个键」混为一谈；真实 Loader 无配置行的 `ctx.fiber.rawConfig ?? ctx.fiber.config` 都是 `undefined`，不是 `{}`。
- **正确做法**：判定顺序：测试替身无 `fiber` → 按当前配置值处理；真实 `fiber` 无 config → 未显式配置（`false`）；有 config 对象时才看 `hasOwnProperty`。读取优先级固定为「组件行显式值 → 旧主行兼容值 → schema 默认值」。单测覆盖两态，真实 Loader 用「旧主行 60000/90000、组件行无配置 → 重启后 diag 回退到 60/90」与「组件行显式保存 → 覆盖旧值」两组数据验证。
- **反例**：`rawConfig && hasOwn(...)` 把 `undefined` 当作显式；直接删除旧字段让用户升级后静默丢配置；只在单元测试里构造 `rawConfig: {}`，不测真实 Loader 的 `undefined`。

## 4. UI 自动化定位：`clickText('会话增强')` 会点中启用开关

- **现象**：在插件页用 `clickText('会话增强')` 想打开卡片，结果命中多个节点并点到卡片右侧的启用开关，把 bundle 在 profile 里关掉；由于旧 web 进程仍保留已加载的插件，诊断接口还能响应，容易形成「测试通过但 profile 已被改坏」的假象。
- **根因**：卡片标题、描述、开关的 `aria-label` 都含「会话增强」；文本匹配不做精确归属。
- **正确做法**：用 `[data-plugin-package="dsh-session-enhance"] button[aria-label^="查看"]` 打开卡片、`button[aria-label^="配置"]` 打开行配置、`[data-plugin-row="include:..."]` 限定行；停用/启用组件用行级 `button[aria-label^="启用组件"]`。操作后立刻 eval 校验 `data-plugin-status` / 行文本 / `dsh.profile.bundles`。
- **反例**：对通用显示名用 `clickText`；在运行中的沙箱手动改 profile 或点 bundle 开关后不核对 profile；把「旧进程仍响应」误判为配置未保存。

## 验收清单（本轮新增）

- `node --test` 全绿（含 `test/row-config.test.mjs`、`test/stream-timeouts.test.mjs` 的延迟注入用例）。
- 真实 web 沙箱（全新进程）：8 个组件行「运行中」；`timeout` / `cua` / `offpeak` 行均有「配置」入口；打开后字段数量与 Host `Config` 一致；`timeout` 保存非法值被拒、保存合法值后 `context/diag.llmTimeouts` 热更新；停用行后配置入口消失且对应诊断字段省略。
- 静态门禁：`check-plugin-components.mjs`（devkit）检查子组件行 volatile `Config` 必须有 `plugins.row.config` 注册；`check-plugin-locale` / lint / client-bundle / release 全绿。
