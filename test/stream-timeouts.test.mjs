/**
 * 1.44.0：模型请求的两道流式超时（首字节 / 静默）。
 *
 * 本文件覆盖三层：
 *
 * 1. **Host 配置**：两个字段的默认值 / volatile / 区间归一；
 * 2. **超时执行**：`enforceStreamTimeouts()` 的透传、首字节超时、静默超时、
 *    `idleMs = 0` 关闭、下游报错透传；以及 `fuseSignal()` 的双向 abort；
 * 3. **服务层安装**：优先 patch `adapterStream`（换 signal + 超时 + 真正 abort）、
 *    幂等、restore、以及私有方法缺失时的事件降级通道；
 * 4. **浏览器半**：`settingsTimeoutField` 的「毫秒存储 / 秒显示」换算与范围校验，
 *    以及设置卡片确实渲染出「超时配置」区块。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Config } from '../index.js';
import {
  FIRST_BYTE_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  FIRST_BYTE_MIN_MS,
  FIRST_BYTE_MAX_MS,
  IDLE_MIN_MS,
  IDLE_MAX_MS,
  createTimeoutDiagnostics,
  enforceStreamTimeouts,
  fuseSignal,
  installLlmTimeouts,
  normalizeFirstByteTimeoutMs,
  normalizeIdleTimeoutMs,
  readTimeoutPlan,
  timeoutFinishChunk,
} from '../lib/llm/timeouts.mjs';

// #region 小工具

/**
 * 把 chunk 数组包成一条 async iterable；元素可以是 chunk，也可以是 `{ delayMs }` / `{ error }` 指令。
 *
 * @param {Array<any>} script - 脚本项。
 * @returns {{ stream: AsyncIterable<any>, closed: () => boolean }} 流与关闭探针。
 */
function scriptedStream(script) {
  let closed = false;
  return {
    stream: {
      async *[Symbol.asyncIterator]() {
        try {
          for (const item of script) {
            if (item !== null && typeof item === 'object' && 'delayMs' in item) {
              await new Promise((resolve) => setTimeout(resolve, item.delayMs));
              continue;
            }
            if (item !== null && typeof item === 'object' && 'error' in item) throw item.error;
            yield item;
          }
        } finally {
          closed = true;
        }
      },
    },
    closed: () => closed,
  };
}

/**
 * 永远不产出、但可以被 `return()` 关闭的流。
 *
 * @returns {{ stream: AsyncIterable<any>, closed: () => boolean, returned: () => boolean }} 流与探针。
 */
function stalledStream() {
  let closed = false;
  let returned = false;
  return {
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise(() => {}),
          return: async () => {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    },
    closed: () => closed,
    returned: () => returned,
  };
}

/**
 * 收一条流的所有 chunk。
 *
 * @param {AsyncIterable<any>} stream - 流。
 * @returns {Promise<any[]>} chunk 数组。
 */
async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// #endregion

// #region Host 配置

test('Config 声明两道超时：number + volatile + 默认 60s / 120s', () => {
  for (const [key, expected] of [
    ['streamFirstByteTimeoutMs', FIRST_BYTE_TIMEOUT_MS],
    ['streamIdleTimeoutMs', IDLE_TIMEOUT_MS],
  ]) {
    const field = Config.dict[key];
    assert.ok(field, `${key} 必须声明`);
    assert.equal(field.type, 'number', key);
    assert.equal(field.meta.volatile, true, `${key} 必须 volatile（设置页保存后热更新）`);
    assert.equal(field.meta.default, expected, key);
  }
  assert.equal(FIRST_BYTE_TIMEOUT_MS, 60_000);
  assert.equal(IDLE_TIMEOUT_MS, 120_000);

  const parsed = new Config({});
  assert.equal(parsed.streamFirstByteTimeoutMs.get(), 60_000);
  assert.equal(parsed.streamIdleTimeoutMs.get(), 120_000);
});

test('超时归一：缺省回默认、越界收敛、静默 0 = 关闭', () => {
  assert.equal(normalizeFirstByteTimeoutMs(undefined), FIRST_BYTE_TIMEOUT_MS);
  assert.equal(normalizeFirstByteTimeoutMs(Number.NaN), FIRST_BYTE_TIMEOUT_MS);
  assert.equal(normalizeFirstByteTimeoutMs('abc'), FIRST_BYTE_TIMEOUT_MS);
  assert.equal(normalizeFirstByteTimeoutMs(0), FIRST_BYTE_MIN_MS, '0 收敛到下限 1s');
  assert.equal(normalizeFirstByteTimeoutMs(999), FIRST_BYTE_MIN_MS);
  assert.equal(normalizeFirstByteTimeoutMs(90_000), 90_000);
  assert.equal(normalizeFirstByteTimeoutMs(999_999), FIRST_BYTE_MAX_MS);
  assert.equal(normalizeFirstByteTimeoutMs('45000'), 45_000);

  assert.equal(normalizeIdleTimeoutMs(undefined), IDLE_TIMEOUT_MS);
  assert.equal(normalizeIdleTimeoutMs(0), 0, '0 是合法的「关闭」');
  assert.equal(normalizeIdleTimeoutMs(1), IDLE_MIN_MS);
  assert.equal(normalizeIdleTimeoutMs(59_999), IDLE_MIN_MS);
  assert.equal(normalizeIdleTimeoutMs(180_000), 180_000);
  assert.equal(normalizeIdleTimeoutMs(10_000_000), IDLE_MAX_MS);
});

test('readTimeoutPlan：读取器抛错时回默认，不炸主流程', () => {
  assert.deepEqual(readTimeoutPlan(() => 30_000, () => 0), { firstByteMs: 30_000, idleMs: 0 });
  assert.deepEqual(readTimeoutPlan(undefined, undefined), {
    firstByteMs: FIRST_BYTE_TIMEOUT_MS,
    idleMs: IDLE_TIMEOUT_MS,
  });
  assert.deepEqual(
    readTimeoutPlan(
      () => {
        throw new Error('config gone');
      },
      () => {
        throw new Error('config gone');
      },
    ),
    { firstByteMs: FIRST_BYTE_TIMEOUT_MS, idleMs: IDLE_TIMEOUT_MS },
  );
});

test('timeoutFinishChunk：与适配器失败同形状（finish + error + TIMEOUT）', () => {
  const chunk = timeoutFinishChunk('first-byte', 60_000);
  assert.equal(chunk.type, 'finish');
  assert.equal(chunk.reason.kind, 'error');
  assert.equal(chunk.reason.failure.code, 'TIMEOUT');
  assert.match(chunk.reason.failure.message, /first-byte timeout after 60000ms/);
});

// #endregion

// #region 超时执行

test('正常流原样透传（不超时）', async () => {
  const { stream } = scriptedStream([
    { type: 'text-delta', index: 0, text: 'ok' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const chunks = await collect(enforceStreamTimeouts(stream, { firstByteMs: 200, idleMs: 200 }));
  assert.deepEqual(chunks, [
    { type: 'text-delta', index: 0, text: 'ok' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
});

test('首字节超时：产出 TIMEOUT 终局、abort controller、关闭下游', async () => {
  const stalled = stalledStream();
  const controller = new AbortController();
  const timeouts = [];
  const chunks = await collect(
    enforceStreamTimeouts(stalled.stream, {
      firstByteMs: 20,
      idleMs: 20,
      controller,
      onTimeout: (kind, ms) => timeouts.push([kind, ms]),
    }),
  );

  assert.equal(chunks.length, 1, '超时后只应剩一条终局 finish');
  assert.equal(chunks[0].type, 'finish');
  assert.equal(chunks[0].reason.kind, 'error');
  assert.equal(chunks[0].reason.failure.code, 'TIMEOUT');
  assert.match(chunks[0].reason.failure.message, /stream first-byte timeout after 20ms/);
  assert.equal(controller.signal.aborted, true, '超时必须 abort 自己的 controller（用于取消 HTTP）');
  assert.deepEqual(timeouts, [['first-byte', 20]]);
  await tick(5);
  assert.equal(stalled.returned(), true, '超时后应尽力关闭下游迭代器');
});

test('静默超时：第一个 chunk 之后卡住 → 只报 idle', async () => {
  const { stream } = scriptedStream([
    { type: 'text-delta', index: 0, text: 'first' },
    { delayMs: 200 },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const controller = new AbortController();
  const chunks = await collect(
    enforceStreamTimeouts(stream, { firstByteMs: 200, idleMs: 20, controller }),
  );

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].type, 'text-delta');
  assert.equal(chunks[1].reason.failure.code, 'TIMEOUT');
  assert.match(chunks[1].reason.failure.message, /stream idle timeout after 20ms/);
  assert.equal(controller.signal.aborted, true);
});

test('静默 0 = 关闭该道闸（慢流仍能跑完）', async () => {
  const { stream } = scriptedStream([
    { type: 'text-delta', index: 0, text: 'a' },
    { delayMs: 30 },
    { type: 'text-delta', index: 0, text: 'b' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const chunks = await collect(enforceStreamTimeouts(stream, { firstByteMs: 200, idleMs: 0 }));
  assert.equal(chunks.length, 3);
  assert.equal(chunks[1].text, 'b');
});

test('下游报错原样抛出（超时包装不吞错）', async () => {
  const { stream } = scriptedStream([{ error: new Error('boom') }]);
  await assert.rejects(
    () => collect(enforceStreamTimeouts(stream, { firstByteMs: 200, idleMs: 200 })),
    /boom/,
  );
});

test('fuseSignal：任一上游 abort 都会传导', () => {
  const local = new AbortController();
  const upstream = new AbortController();
  const fused = fuseSignal(upstream.signal, local.signal);
  assert.equal(fused.aborted, false);

  upstream.abort(new Error('user stop'));
  assert.equal(fused.aborted, true);
  assert.match(String(fused.reason?.message), /user stop/);

  const local2 = new AbortController();
  const fused2 = fuseSignal(undefined, local2.signal);
  local2.abort();
  assert.equal(fused2.aborted, true, '没有上游时直接用本地 signal');
});

// #endregion

// #region 服务层安装

/**
 * 造一个带 `adapterStream` 的假 llm 服务。
 *
 * @param {() => AsyncIterable<any>} [behaviour] - 自定义适配器流。
 * @returns {{ llm: any, seen: any[] }} 服务与每次调用看到的 options。
 */
function fakeLlm(behaviour) {
  const seen = [];
  const llm = {
    async *adapterStream(options) {
      seen.push(options);
      if (behaviour !== undefined) {
        yield* behaviour(options);
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    stream(options) {
      return this.adapterStream(options);
    },
  };
  return { llm, seen };
}

/**
 * 造一个最小 ctx。
 *
 * @param {any} llm - llm 服务（`undefined` 表示缺失）。
 * @returns {any} ctx。
 */
function fakeCtx(llm) {
  const listeners = [];
  const removed = [];
  return {
    get(key) {
      return key === 'llm' ? llm : undefined;
    },
    on(event, handler) {
      listeners.push({ event, handler });
      return () => removed.push(event);
    },
    effect(fn) {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    collected: { listeners, removed },
  };
}

test('安装（adapter 模式）：超时后 abort 注入的 signal，恢复原始方法', async () => {
  const { llm, seen } = fakeLlm(async function* () {
    await new Promise(() => {});
  });
  const ctx = fakeCtx(llm);
  const original = llm.adapterStream;
  const installed = installLlmTimeouts(ctx, {
    readPlan: () => ({ firstByteMs: 20, idleMs: 20 }),
  });
  assert.equal(installed.mode, 'adapter');
  assert.notEqual(llm.adapterStream, original, '必须换掉 adapterStream');

  const chunks = await collect(llm.stream({ provider: 'p', model: 'm', messages: [] }));
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].reason.failure.code, 'TIMEOUT');
  assert.match(chunks[0].reason.failure.message, /first-byte timeout after 20ms/);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal?.aborted, true, '给适配器的 signal 必须已 abort（真正取消 HTTP）');

  installed.restore();
  assert.equal(llm.adapterStream, original, 'restore 必须还原原方法');
});

test('安装（adapter 模式）：正常流不受影响，且被注入独立的 signal', async () => {
  const { llm, seen } = fakeLlm();
  const ctx = fakeCtx(llm);
  const upstream = new AbortController();
  installLlmTimeouts(ctx, { readPlan: () => ({ firstByteMs: 200, idleMs: 200 }) });

  const chunks = await collect(
    llm.stream({ provider: 'p', model: 'm', messages: [], signal: upstream.signal }),
  );
  assert.equal(chunks.length, 2);
  assert.equal(seen[0].signal.aborted, false);
  assert.notEqual(seen[0].signal, upstream.signal, '应注入合成 signal，便于超时时单独 abort');
});

test('安装幂等：重复安装不会套第二层', () => {
  const { llm } = fakeLlm();
  const ctx = fakeCtx(llm);
  const first = installLlmTimeouts(ctx, { readPlan: () => ({ firstByteMs: 20, idleMs: 20 }) });
  const patched = llm.adapterStream;
  const second = installLlmTimeouts(ctx, { readPlan: () => ({ firstByteMs: 20, idleMs: 20 }) });
  assert.equal(first.mode, 'adapter');
  assert.equal(second.mode, 'adapter');
  assert.equal(llm.adapterStream, patched, '第二次安装必须 no-op');
  assert.equal(ctx.collected.listeners.length, 0, '不能落到事件降级通道');
});

test('私有方法缺失时降级为 llm/stream 监听：仍能快速失败并正确卸载', async () => {
  const { llm } = fakeLlm();
  delete llm.adapterStream;
  const ctx = fakeCtx(llm);
  const installed = installLlmTimeouts(ctx, {
    readPlan: () => ({ firstByteMs: 20, idleMs: 0 }),
  });
  assert.equal(installed.mode, 'event');
  assert.equal(ctx.collected.listeners.length, 1);
  assert.equal(ctx.collected.listeners[0].event, 'llm/stream');

  const stalled = stalledStream();
  const wrapped = ctx.collected.listeners[0].handler(
    { provider: 'p', model: 'm' },
    () => stalled.stream,
  );
  const chunks = await collect(wrapped);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].reason.failure.code, 'TIMEOUT');

  installed.restore();
  assert.deepEqual(ctx.collected.removed, ['llm/stream']);
});

test('llm 服务缺失时安静降级（mode = none）', () => {
  const installed = installLlmTimeouts(fakeCtx(undefined), { readPlan: () => ({}) });
  assert.equal(installed.mode, 'none');
  installed.restore();
});

test('超时诊断：计数 + 最近一次归因（provider / model / purpose）', async () => {
  const diagnostics = createTimeoutDiagnostics();
  assert.equal(diagnostics.snapshot().firstByteTimeouts, 0);
  assert.equal(diagnostics.snapshot().lastTimeoutKind, '');

  // 首字节超时
  const first = fakeLlm(async function* () {
    await new Promise(() => {});
  });
  const ctx = fakeCtx(first.llm);
  installLlmTimeouts(ctx, {
    readPlan: () => ({ firstByteMs: 20, idleMs: 20 }),
    diagnostics,
  });
  await collect(
    first.llm.stream({ provider: 'sub2api', model: 'deepseek-flash', messages: [], purpose: 'compaction' }),
  );
  let snap = diagnostics.snapshot();
  assert.equal(snap.firstByteTimeouts, 1);
  assert.equal(snap.idleTimeouts, 0);
  assert.equal(snap.lastTimeoutKind, 'first-byte');
  assert.equal(snap.lastTimeoutProvider, 'sub2api');
  assert.equal(snap.lastTimeoutModel, 'deepseek-flash');
  assert.equal(snap.lastTimeoutPurpose, 'compaction');
  assert.match(snap.lastTimeoutAt, /^\d{4}-\d{2}-\d{2}T/);

  // 静默超时（换一个 llm 实例，避免 patchedLlms 幂等短路）
  const idleLlm = fakeLlm(async function* () {
    yield { type: 'text-delta', index: 0, text: 'first' };
    await new Promise(() => {});
  });
  const idleCtx = fakeCtx(idleLlm.llm);
  installLlmTimeouts(idleCtx, {
    readPlan: () => ({ firstByteMs: 200, idleMs: 20 }),
    diagnostics,
  });
  await collect(idleLlm.llm.stream({ provider: 'p', model: 'm', messages: [] }));
  snap = diagnostics.snapshot();
  assert.equal(snap.firstByteTimeouts, 1, '静默超时不增加首字节计数');
  assert.equal(snap.idleTimeouts, 1);
  assert.equal(snap.lastTimeoutKind, 'idle');
});

test('调用方已 abort 时撞上超时：只清理、不产出 TIMEOUT、不计诊断', async () => {
  const diagnostics = createTimeoutDiagnostics();
  const caller = new AbortController();
  caller.abort(new Error('user stop'));
  const { llm } = fakeLlm(async function* () {
    await new Promise(() => {});
  });
  const ctx = fakeCtx(llm);
  installLlmTimeouts(ctx, {
    readPlan: () => ({ firstByteMs: 20, idleMs: 20 }),
    diagnostics,
  });

  const chunks = await collect(
    llm.stream({ provider: 'p', model: 'm', messages: [], signal: caller.signal }),
  );
  assert.deepEqual(chunks, [], '用户中止不应被记成上游超时');
  assert.equal(diagnostics.snapshot().firstByteTimeouts, 0);
  assert.equal(diagnostics.snapshot().idleTimeouts, 0);
});

// #endregion

// #region 浏览器半：毫秒存储 / 秒显示

/**
 * 载入手写 client bundle（与 `offpeak-client.test.mjs` 同一套加载方式）。
 *
 * ESM 模块只求值一次，所以这里缓存 Promise：多个 `test()` 共用同一个 bundle。
 *
 * @returns {Promise<any>} bundle 的导出。
 */
let clientBundlePromise;
function loadClientBundle() {
  if (clientBundlePromise !== undefined) return clientBundlePromise;
  clientBundlePromise = (async () => {
    /** import 之前必须先摆好 window（bundle 顶层就会调用 load）。 */
    const captured = { definition: null };
    globalThis.window = {
      __ModuleLoader__: {
        load(definition) {
          captured.definition = definition;
        },
      },
    };

    await import(new URL('../client.js', import.meta.url).href);
    assert.ok(captured.definition, 'client.js 必须调用 window.__ModuleLoader__.load');

    const jsxRuntime = {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
    };
    const primitiveCache = new Map();
    const primitives = new Proxy(
      {},
      {
        get(_target, key) {
          if (!primitiveCache.has(key)) {
            primitiveCache.set(key, function Placeholder() {
              return null;
            });
          }
          return primitiveCache.get(key);
        },
      },
    );

    return captured.definition.factory((specifier) => {
      if (specifier === 'react/jsx-runtime') return jsxRuntime;
      if (specifier === 'react') {
        return {
          useState: (value) => [value, () => {}],
          useEffect: () => {},
          useMemo: (factory) => factory(),
          useRef: (value) => ({ current: value }),
        };
      }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
      throw new Error(`client-modules: require("${specifier}") missed the module table`);
    });
  })();
  return clientBundlePromise;
}

test('client bundle：超时字段「毫秒存储 / 秒显示」+ 范围校验', async () => {
  const bundle = await loadClientBundle();

  const firstByte = bundle.settingsTimeoutField('streamFirstByteTimeoutMs', 1, 120, false);
  assert.equal(firstByte.format(60_000), '60');
  assert.equal(firstByte.format(1_000), '1');
  assert.equal(firstByte.format(undefined), '');
  assert.deepEqual(firstByte.parse('60'), { kind: 'set', value: 60_000 });
  assert.deepEqual(firstByte.parse('120'), { kind: 'set', value: 120_000 });
  assert.equal(firstByte.parse('0'), undefined, '首字节不允许关闭');
  assert.equal(firstByte.parse('121'), undefined);
  assert.equal(firstByte.parse('1.5'), undefined);
  assert.equal(firstByte.parse(''), undefined);
  assert.equal(firstByte.parse('abc'), undefined);

  const idle = bundle.settingsTimeoutField('streamIdleTimeoutMs', 60, 600, true);
  assert.equal(idle.format(120_000), '120');
  assert.equal(idle.format(0), '0');
  assert.deepEqual(idle.parse('0'), { kind: 'set', value: 0 }, '0 = 关闭');
  assert.deepEqual(idle.parse('120'), { kind: 'set', value: 120_000 });
  assert.deepEqual(idle.parse('600'), { kind: 'set', value: 600_000 });
  assert.equal(idle.parse('59'), undefined);
  assert.equal(idle.parse('601'), undefined);
  assert.equal(idle.parse('abc'), undefined);
});

test('设置卡片渲染出「超时配置」区块与两个数值字段', async () => {
  const bundle = await loadClientBundle();
  const state = {
    available: true,
    writable: true,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    autoCompact: { text: 'true', overridden: false, invalid: false },
    memoryHygiene: { text: 'true', overridden: false, invalid: false },
    firstByteTimeout: { text: '60', overridden: false, invalid: false },
    idleTimeout: { text: '120', overridden: false, invalid: false },
  };
  const edited = [];
  const t = (key) => key;
  const tree = bundle.AutoCompactCard({
    view: 'page',
    t,
    useAutoCompactCard: (selector) => selector(state),
    save: () => {},
    discard: () => {},
    edit: (field, text) => edited.push([field, text]),
    resetField: () => {},
  });

  /** 深度收集渲染树里的元素。 */
  const nodes = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node !== 'object') return;
    nodes.push(node);
    walk(node.props?.children);
  };
  walk(tree);

  // 卡片接线：既有自动压缩开关，又把「超时配置」组件接进 children。
  assert.ok(
    nodes.some((node) => node.props?.label === 'settings.autoCompact'),
    '自动压缩开关必须仍在',
  );
  const memoryRow = nodes.find((node) => node.props?.id === 'plugin-config-session-enhance-memory-hygiene');
  assert.ok(memoryRow, '设置卡片必须暴露宿主内存卫生开关');
  assert.equal(memoryRow.props.label, 'settings.memoryHygiene');
  memoryRow.props.onEdit(false);
  assert.deepEqual(edited.at(-1), ['memoryHygiene', 'false']);
  assert.ok(
    nodes.some((node) => node.type === bundle.TimeoutConfiguration),
    '设置卡片必须接上 TimeoutConfiguration 区块',
  );

  // 区块本身：标题 + 两个数值字段 + 点击时写回的字段名 / 秒→毫秒换算。
  const section = bundle.TimeoutConfiguration({
    t,
    state,
    edit: (field, text) => edited.push([field, text]),
    resetField: () => {},
  });
  const sectionNodes = [];
  const walkSection = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const child of node) walkSection(child);
      return;
    }
    if (typeof node !== 'object') return;
    sectionNodes.push(node);
    walkSection(node.props?.children);
  };
  walkSection(section);

  assert.ok(
    sectionNodes.find((node) => node.props?.['data-settings-section'] === 'timeouts'),
    '区块必须带 data-settings-section="timeouts"',
  );
  assert.ok(sectionNodes.some((node) => node.props?.children === 'settings.timeoutsTitle'));
  const labels = sectionNodes.map((node) => node.props?.label).filter((label) => typeof label === 'string');
  assert.ok(labels.includes('settings.firstByteTimeout'), '应渲染「流式首字节超时」字段');
  assert.ok(labels.includes('settings.idleTimeout'), '应渲染「流式静默超时」字段');

  const firstByteField = sectionNodes.find((node) => node.props?.id === 'plugin-config-session-enhance-stream-first-byte');
  assert.ok(firstByteField);
  firstByteField.props.onEdit('90');
  assert.deepEqual(edited.at(-1), ['streamFirstByteTimeoutMs', '90']);

  const idleField = sectionNodes.find((node) => node.props?.id === 'plugin-config-session-enhance-stream-idle');
  assert.ok(idleField);
  idleField.props.onEdit('0');
  assert.deepEqual(edited.at(-1), ['streamIdleTimeoutMs', '0']);
});

test('静态门禁：配置字段 / 中文文案与「只做两道流式超时」的定稿一致', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(source, /streamFirstByteTimeoutMs/);
  assert.match(source, /streamIdleTimeoutMs/);
  assert.match(source, /settings\.timeoutsTitle/);
  assert.match(source, /超时配置/);
  assert.match(source, /等待首个数据块的最大时间，范围 1-120 秒，默认 60 秒/);
  assert.match(source, /数据块之间的最大间隔，范围 60-600 秒，填 0 禁用（防止中途卡住）/);
  assert.match(source, /plugin-config-session-enhance-memory-hygiene/);
  assert.match(source, /'settings\.memoryHygiene': '宿主内存卫生'/);
  // 1.44.0 与用户确认：只做「流式首字节」「流式静默」两道，不引入「非流式」字段。
  assert.equal(source.includes('非流式'), false, '不应出现「非流式」字段/文案');
});

/** 模拟 Cordis service 代理：每次属性访问都返回新的函数 Proxy（真实行为）。 */
function cordisLikeService(target) {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      if (typeof value === 'function') {
        return new Proxy(value, { apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg, args) });
      }
      return value;
    },
    set(t, prop, value, receiver) {
      return Reflect.set(t, prop, value, receiver);
    },
  });
}

test('1.45.12：Cordis 代理下重复安装只包一层 adapterStream，不再依赖 WeakSet(对象身份)', async () => {
  const { llm: base } = fakeLlm();
  const makeCtx = () => fakeCtx(cordisLikeService(base));
  const original = base.adapterStream;
  const first = installLlmTimeouts(makeCtx(), { readPlan: () => ({ firstByteMs: 200, idleMs: 200 }) });
  assert.equal(first.mode, 'adapter');
  const firstWrapper = base.adapterStream;
  assert.notEqual(firstWrapper, original);
  assert.equal(firstWrapper.name, 'adapterStreamWithTimeouts');

  // 每次 apply / 测试里 ctx.get 都拿到新的 service Proxy。
  const second = installLlmTimeouts(makeCtx(), { readPlan: () => ({ firstByteMs: 200, idleMs: 200 }) });
  const third = installLlmTimeouts(makeCtx(), { readPlan: () => ({ firstByteMs: 200, idleMs: 200 }) });
  assert.equal(second.mode, 'adapter');
  assert.equal(third.mode, 'adapter');
  assert.equal(base.adapterStream, firstWrapper, '重复安装不得再叠 wrapper');

  const chunks = await collect(cordisLikeService(base).adapterStream({ provider: 'p', model: 'm' }));
  assert.equal(chunks.length, 2, '经代理调用仍应正常产出');

  first.restore();
  assert.notEqual(base.adapterStream, firstWrapper, 'restore 必须识别自己的 wrapper 并还原');
  const restoredChunks = await collect(base.adapterStream({ provider: 'p', model: 'm' }));
  assert.equal(restoredChunks.length, 2);
});

test('1.45.12：HMR 后旧模块实例的 adapterStream wrapper 被丢弃，从官方方法重装', async () => {
  const base = Object.create({
    async *adapterStream() {
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  const staleWrapper = function adapterStreamWithTimeouts() {
    throw new Error('stale timeout wrapper must not be called');
  };
  staleWrapper[Symbol.for('dsh-session-enhance.stream-timeouts-wrapper')] = true;
  staleWrapper[Symbol.for('dsh-session-enhance.stream-timeouts-instance')] = { token: 'previous-module' };
  base.adapterStream = staleWrapper;
  const ctx = fakeCtx(cordisLikeService(base));
  const installed = installLlmTimeouts(ctx, { readPlan: () => ({ firstByteMs: 200, idleMs: 200 }) });
  assert.equal(installed.mode, 'adapter');
  assert.notEqual(base.adapterStream, staleWrapper);
  assert.equal(base.adapterStream.name, 'adapterStreamWithTimeouts');
  const chunks = await collect(cordisLikeService(base).adapterStream({ provider: 'p', model: 'm' }));
  assert.equal(chunks.length, 2);
});

// #endregion
