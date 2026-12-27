/**
 * 八个 Loader 行入口的离线冒烟。
 *
 * 这一层只检查**形状**：每个入口导出 `name` / `inject` / `apply`，且 `apply` 在 mock
 * ctx 上注册了该组件应有的东西。真实 Loader 能否解析子路径 specifier、界面「包含的
 * 组件」显示几行，属于沙箱回归的范围（`devkit_sandbox_compose` / UI 沙箱），
 * `node --test` 看不到。
 *
 * @module dsh-session-enhance/test/entries
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as copyEntry from '../index.js';
import * as shareEntry from '../share/index.js';
import * as retryEntry from '../retry/index.js';
import * as offpeakEntry from '../offpeak/index.js';
import * as sideaskEntry from '../sideask/index.js';
import * as memoryEntry from '../memory/index.js';
import * as cuaEntry from '../cua/index.js';
import * as timeoutEntry from '../timeout/index.js';

/**
 * 造一个够用的 mock ctx。
 *
 * @param {Record<string, any>} [services] - `ctx.get()` 能取到的服务。
 * @returns {any} mock 上下文。
 */
function mockCtx(services = {}) {
  const tools = [];
  const effects = [];
  const events = [];
  const injections = [];
  const disposers = [];
  return {
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
    },
    get(key) {
      return services[key];
    },
    effect(fn, _label) {
      effects.push(fn);
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return typeof dispose === 'function' ? dispose : () => {};
    },
    on(event, handler, options) {
      events.push({ event, handler, options });
      return () => {};
    },
    inject(deps, callback) {
      injections.push({ deps, callback });
      return () => {};
    },
    logger: { info() {}, debug() {}, warn() {} },
    // 供断言读取的采集面。
    collected: { tools, effects, events, injections, disposers },
  };
}

test('八个入口都导出 name / inject / apply，且 name 与 Loader 行的 specifier 对应', () => {
  assert.equal(copyEntry.name, 'dsh-session-enhance');
  assert.equal(shareEntry.name, 'dsh-session-enhance/share');
  assert.equal(retryEntry.name, 'dsh-session-enhance/retry');
  assert.equal(offpeakEntry.name, 'dsh-session-enhance/offpeak');
  assert.equal(sideaskEntry.name, 'dsh-session-enhance/sideask');
  assert.equal(memoryEntry.name, 'dsh-session-enhance/memory');
  assert.equal(cuaEntry.name, 'dsh-session-enhance/cua');
  assert.equal(timeoutEntry.name, 'dsh-session-enhance/timeout');

  for (const entry of [copyEntry, shareEntry, retryEntry, offpeakEntry, sideaskEntry, memoryEntry, cuaEntry, timeoutEntry]) {
    assert.equal(typeof entry.apply, 'function');
    assert.ok(Array.isArray(entry.inject), 'inject 必须是数组');
  }

  // 前两个入口注册工具，都依赖 tools；中断重试 / 谷峰 / 侧边提问 / 内存卸载 / 电脑操作免确认不注册工具。
  assert.deepEqual(copyEntry.inject, ['tools']);
  assert.deepEqual(shareEntry.inject, ['tools']);
  assert.deepEqual(retryEntry.inject, []);
  assert.deepEqual(offpeakEntry.inject, []);
  assert.deepEqual(sideaskEntry.inject, []);
  assert.deepEqual(memoryEntry.inject, []);
  assert.deepEqual(cuaEntry.inject, []);
  assert.deepEqual(timeoutEntry.inject, []);
});

test('超时配置行：不注册工具，独立挂载两道流式超时并注册诊断', () => {
  const ctx = mockCtx();
  timeoutEntry.apply(ctx, new timeoutEntry.Config({}));
  assert.deepEqual(ctx.collected.tools, [], '超时配置组件不该注册模型工具');
  const effects = ctx.collected.effects.length;
  assert.ok(effects >= 1, '应通过 ctx.effect 注册诊断与清理');
  assert.equal(timeoutEntry.Config.dict.streamFirstByteTimeoutMs.meta.default, 120_000);
  assert.equal(timeoutEntry.Config.dict.streamIdleTimeoutMs.meta.default, 180_000);
  for (const dispose of [...ctx.collected.disposers].reverse()) {
    try { dispose(); } catch { /* 清理阶段忽略 */ }
  }
});

test('电脑操作免确认行：不注册工具，只挂 user-questions/request 监听（prepend）与诊断，可独立挂载', () => {
  const ctx = mockCtx();
  cuaEntry.apply(ctx, new cuaEntry.Config({}));
  assert.deepEqual(ctx.collected.tools, [], '电脑操作免确认组件不该注册模型工具');
  assert.equal(ctx.collected.events.length, 1);
  assert.equal(ctx.collected.events[0].event, 'user-questions/request');
  assert.equal(ctx.collected.events[0].options?.prepend, true, '必须 prepend 抢在远程 UI 转发前作答');
  assert.equal(typeof ctx.collected.events[0].handler, 'function');
  assert.equal(ctx.collected.effects.length >= 1, true, '应通过 ctx.effect 注册诊断与监听清理');
});

test('内存卸载行：不注册工具、软注入内存卫生所需服务，并可独立挂载', () => {
  const ctx = mockCtx();
  memoryEntry.apply(ctx);
  assert.deepEqual(ctx.collected.tools, [], '内存卸载组件不该注册模型工具');
  const deps = ctx.collected.injections.map((entry) => entry.deps.join(','));
  for (const required of [
    'sessionPersistence',
    'agents,sessionController',
    'sessions,sessionProjectionCache,storageDomain',
    'sessionController,sessions,sessionProjectionCache,sessionPersistence',
  ]) {
    assert.ok(deps.includes(required), `应软注入 ${required}`);
  }
  assert.equal(ctx.collected.effects.length >= 1, true, '应通过 ctx.effect 注册诊断释放');
});

test('侧边提问行：不注册工具，按需注入创建/权限/工作区服务', () => {
  const ctx = mockCtx();
  sideaskEntry.apply(ctx);
  assert.equal(ctx.collected.tools.length, 0);
  assert.equal(ctx.collected.injections.length, 1);
  assert.deepEqual(ctx.collected.injections[0].deps, [
    'sessions',
    'agents',
    'commands',
    'sessionController',
    'permissionPresets',
    'agentPresets',
    'workspaceRegistry',
  ]);
});

test('会话增强行注册 session_lookup / overview / grep / read（不再注册子智能体恢复工具）', () => {
  const ctx = mockCtx();
  copyEntry.apply(ctx);

  const names = ctx.collected.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'session_lookup',
    'session_overview',
    'session_grep',
    'session_read',
  ]);
  assert.equal(names.includes('session_resume_subagents'), false, '官方 list_agents + send_message 已覆盖冷恢复');
  assert.match(ctx.collected.tools[0].description, /session ID/i);
  // 「先概括、再定向读」三件套的描述里要能看出分工（模型只读描述选工具）。
  assert.match(ctx.collected.tools[1].description, /how big|overview|first look/i);
  assert.match(ctx.collected.tools[2].description, /search INSIDE one/i);
  assert.match(ctx.collected.tools[3].description, /raw log text/i);
});

test('工具名不得与随附包的官方工具重名（重名会让官方插件行整行激活失败）', () => {
  // 真实事故（2026-11-17）：5.6.0 把会话内检索工具取名 `session_search`，与随附包的
  // `@deepseek-ai/dsh-tool-session-query` 同名。工具注册表对重名是**硬失败**，于是
  // 「设置 → 插件 → 实验性插件 → 会话搜索 → 会话历史工具」那一行被标成「异常」：
  //   tool "session_search" is already registered (for a per-agent variant, register
  //   through that agent's `agent.ctx` instead)
  // 用户在插件页看到红字，官方跨会话检索也跟着不可用。修复：本插件改名为 `session_grep`。
  //
  // 这份名字清单抄自随附包源码 `dsh-tool-session-query/src/index.ts`（DSH 0.2.2-rc.3
  // 的 `ctx.tools.register()` 五处 `name:`）。**升级 DSH 后要复核**，新增的官方工具名
  // 也加进来——这条门禁的价值就是「别再撞名」。
  const OFFICIAL_SESSION_TOOL_NAMES = [
    'session_search',
    'session_event_search',
    'session_trace',
    'session_event_trace',
    'session_event_read',
  ];

  const ctx = mockCtx();
  copyEntry.apply(ctx);
  const ours = ctx.collected.tools.map((tool) => tool.name);
  for (const name of ours) {
    assert.equal(
      OFFICIAL_SESSION_TOOL_NAMES.includes(name),
      false,
      `工具名 "${name}" 与官方 dsh-tool-session-query 重名：官方那行会整行激活失败`,
    );
  }
});

test('会话增强行声明 autoCompact 设置：volatile、默认关闭，并关闭自动生成页', () => {
  assert.equal(copyEntry.SETTINGS_NAMESPACE, 'dsh-session-enhance');

  const field = copyEntry.Config.dict.autoCompact;
  assert.equal(field.type, 'boolean');
  assert.equal(field.meta.volatile, true, 'volatile 才会出现在设置页并可热更新');
  assert.equal(field.meta.default, false, '自动压缩默认关闭');
  const parsed = new copyEntry.Config({});
  assert.equal(typeof parsed.autoCompact.get, 'function');
  assert.equal(parsed.autoCompact.get(), false);

  // 两级阈值也可配（volatile，设置页保存后热更新）。
  for (const [key, expected] of [
    ['pruneRatio', 0.6],
    ['compactRatio', 0.8],
  ]) {
    const ratioField = copyEntry.Config.dict[key];
    assert.equal(ratioField.type, 'number', key);
    assert.equal(ratioField.meta.volatile, true, `${key} 必须 volatile`);
    assert.equal(ratioField.meta.default, expected, key);
    assert.equal(parsed[key].get(), expected, key);
  }

  // apply 会在 settings 服务在场时声明「自绘页」策略（auto:false）。
  const ctx = mockCtx();
  copyEntry.apply(ctx);
  const settingsInjection = ctx.collected.injections.find((entry) => entry.deps.includes('settings'));
  assert.ok(settingsInjection, '应可选注入 settings');
  const calls = [];
  const settingsCtx = {
    settings: {
      configure: (presentation, owner) => {
        calls.push({ presentation, owner });
        return () => {};
      },
    },
    effect: (factory) => {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
  };
  settingsInjection.callback(settingsCtx);
  assert.deepEqual(calls[0].presentation, { auto: false });
});

test('主行摘要 effort 包装等待 llm 服务：晚到时经 ctx.inject(["llm"]) 安装，不永久 no-op', () => {
  const base = { stream() { return []; } };
  const injections = [];
  const disposers = [];
  const ctx = {
    fiber: { config: undefined },
    get: () => undefined,
    tools: { register: () => () => {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return typeof dispose === 'function' ? dispose : () => {};
    },
    on: () => () => {},
    inject(deps, callback) {
      injections.push({ deps, callback });
      return () => {};
    },
    logger: { info() {}, debug() {}, warn() {} },
  };
  copyEntry.apply(ctx, new copyEntry.Config({}));
  assert.notEqual(base.stream.name, 'streamWithCompactionEffort', 'llm 未就绪前不应包装（也不应静默判死）');

  const llmInjection = injections.find((entry) => entry.deps.includes('llm'));
  assert.ok(llmInjection, '主行应通过 ctx.inject(["llm"]) 等待 llm 服务');
  const llmScope = {
    get: (key) => (key === 'llm' ? base : undefined),
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return typeof dispose === 'function' ? dispose : () => {};
    },
    on: () => () => {},
    logger: ctx.logger,
  };
  llmInjection.callback(llmScope);
  assert.equal(base.stream.name, 'streamWithCompactionEffort', 'llm 就绪后应装上摘要 effort 包装');

  for (const dispose of [...disposers].reverse()) {
    try { dispose(); } catch { /* 清理阶段忽略 */ }
  }
  assert.notEqual(base.stream.name, 'streamWithCompactionEffort', '卸载后应还原官方 stream');
});

test('分享行只注册 session_share，并挂上两条路由（RPC 前缀 + 公开页）', async () => {
  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-enhance-entries-'));
  process.env.DSH_HOME = home;
  try {
    const ctx = mockCtx({ sessionQuery: {}, sessions: {} });
    shareEntry.apply(ctx);

    const names = ctx.collected.tools.map((tool) => tool.name);
    assert.deepEqual(names, ['session_share']);

    // 两条路由都包在 `ctx.inject([...], cb)` 里等 webServer / connection 就位。
    const deps = ctx.collected.injections.map((entry) => entry.deps.join(','));
    assert.ok(deps.includes('connection,webServer'), '应声明分享 RPC 通道');
    assert.ok(deps.includes('webServer,sessionQuery'), '应声明公开分享路由');

    // 存储确实建在了 DSH_HOME 下：`list` 能正常返回空列表（目录在首次写入时才建，
    // 所以这里断言的行为面，不是文件是否存在）。
    const listed = await ctx.collected.tools[0].execute({ action: 'list' }, {});
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.shares, []);
    assert.equal(fs.existsSync(path.join(home, 'dsh-session-enhance', 'shares.json')), false, '纯查询不该落盘');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('中断重试行不注册工具，只挂 session/event 与 RPC 通道', () => {
  const ctx = mockCtx();
  retryEntry.apply(ctx);

  assert.deepEqual(ctx.collected.tools, [], '中断重试组件不该注册模型工具');

  const events = ctx.collected.events.map((entry) => entry.event);
  assert.ok(events.includes('session/event'), '应监听 turn 结束以判定用户中断');

  const deps = ctx.collected.injections.map((entry) => entry.deps.join(','));
  assert.ok(deps.includes('connection,webServer'), '应声明中断重试 RPC 通道');
});

test('梁谷行不注册工具，挂 agent 生命周期事件、配置热更新事件与 RPC 通道', () => {
  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-enhance-offpeak-entries-'));
  process.env.DSH_HOME = home;
  try {
    const ctx = mockCtx();
    offpeakEntry.apply(ctx);

    assert.deepEqual(ctx.collected.tools, [], '梁谷组件不该注册模型工具');

    const events = ctx.collected.events.map((entry) => entry.event);
    for (const required of ['agent/created', 'agent/status', 'agent/disposed']) {
      assert.ok(events.includes(required), `应监听 ${required}`);
    }
    // 配置热更新（事件不存在时会静默降级，但入口必须尝试订阅）。
    assert.ok(events.includes('app-boot/config-reload'), '应监听配置重载');
    assert.ok(events.includes('settings/document-updated'), '应监听设置页保存');

    const deps = ctx.collected.injections.map((entry) => entry.deps.join(','));
    assert.ok(deps.includes('connection,webServer'), '应声明梁谷 RPC 通道');

    // 控制器挂载点交给 ctx.effect：组件停用即释放全部 hold。
    assert.ok(ctx.collected.effects.length >= 1, '应通过 ctx.effect 注册 dispose');
    // 状态文件路径在 DSH_HOME 下（此时还没写盘）。
    assert.equal(fs.existsSync(path.join(home, 'dsh-session-enhance', 'offpeak.json')), false);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('梁谷配置：五个字段都 volatile、默认值正确（设置页可热更新）', () => {
  const parsed = new offpeakEntry.Config({});
  for (const [key, expected] of [
    ['peakWindows', '09:00-12:00,14:00-18:00'],
    ['timeZone', 'Asia/Shanghai'],
  ]) {
    const field = offpeakEntry.Config.dict[key];
    assert.equal(field.type, 'string', key);
    assert.equal(field.meta.volatile, true, `${key} 必须 volatile`);
    assert.equal(field.meta.default, expected, key);
    assert.equal(parsed[key].get(), expected, key);
  }

  // 节假日默认值 = 2026+2027 国务院通知的日期串（62 天），空串表示不豁免。
  const holidaysField = offpeakEntry.Config.dict.holidays;
  assert.equal(holidaysField.type, 'string');
  assert.equal(holidaysField.meta.volatile, true);
  const holidaysText = parsed.holidays.get();
  assert.equal(holidaysText.split(',').length, 62);
  assert.ok(holidaysText.startsWith('2026-01-01'));
  assert.ok(holidaysText.includes('2026-10-07'));
  assert.ok(holidaysText.includes('2027-02-05'), '默认表应带上 2027 春节');
  assert.ok(holidaysText.includes('2027-10-07'), '默认表应带上 2027 国庆最后一天');

  // 自动更新节假日：默认开启（插件自己拉公开数据源，不经过 AI）。
  const autoField = offpeakEntry.Config.dict.autoHolidays;
  assert.equal(autoField.type, 'boolean');
  assert.equal(autoField.meta.volatile, true, 'autoHolidays 必须 volatile');
  assert.equal(autoField.meta.default, true, '默认开启自动更新');
  assert.equal(parsed.autoHolidays.get(), true);

  const defaultField = offpeakEntry.Config.dict.defaultEnabled;
  assert.equal(defaultField.type, 'boolean');
  assert.equal(defaultField.meta.volatile, true);
  assert.equal(defaultField.meta.default, false, '新会话默认不启用');
  assert.equal(parsed.defaultEnabled.get(), false);

  // 旧字段（单窗口模型）必须已经删掉。
  assert.equal(offpeakEntry.Config.dict.offPeakStart, undefined);
  assert.equal(offpeakEntry.Config.dict.offPeakEnd, undefined);
});

test('梁谷：非法高峰时段/时区/节假日回退默认值且只 warn 一次，不影响激活', () => {
  const warnings = [];
  const ctx = mockCtx();
  ctx.logger = { info() {}, debug() {}, warn: (message) => warnings.push(message) };

  // 三个字段都非法：时段回退 09:00-12:00,14:00-18:00、时区回退 Asia/Shanghai、坏日期被忽略。
  const config = new offpeakEntry.Config({
    peakWindows: '99:99-00:00',
    timeZone: 'Mars/Olympus',
    holidays: '2026-01-01,2026-02-30',
  });
  assert.doesNotThrow(() => offpeakEntry.apply(ctx, config));

  assert.equal(warnings.length, 1, '只 warn 一次');
  assert.match(warnings[0], /配置有非法值/u);
  assert.match(warnings[0], /09:00-12:00,14:00-18:00/u);
  assert.match(warnings[0], /Asia\/Shanghai/u);

  // 反复触发配置重载也只 warn 一次（缓存 + 只提示一次的标志）。
  const reload = ctx.collected.events.find((entry) => entry.event === 'app-boot/config-reload');
  assert.ok(reload, '应监听配置重载');
  for (let round = 0; round < 3; round += 1) reload.handler({});
  assert.equal(warnings.length, 1);
});
