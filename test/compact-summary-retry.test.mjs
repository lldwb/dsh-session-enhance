/**
 * 1.41.0：摘要调用链路「暂时性上游失败」重试 + 压缩时机闸门。
 *
 * 现场（2026-12-04，session-3ddd97d9）：
 * - 手动 `/compact` 的唯一一次摘要请求在 121 秒后拿到 `503 Service temporarily unavailable`，
 *   整次压缩判死，用户只看到官方泛化文案；
 * - `llm-retry` 只挂在 agent loop 的 `agent/request-error`，压缩摘要走引擎内独立的
 *   `ctx.llm.stream()`，此前没有任何重试；
 * - 失败后的三个回合里 pre-step 每轮把压缩推迟到 turn-stopping，而回合都被用户中止
 *   （turn-stopping 直接 return）→ 51 次超限重试、零次压缩尝试。
 *
 * 本文件覆盖：重试器语义、摘要补丁端到端重试、推迟闸门、引擎解析兜底与诊断可见性。
 *
 * @module dsh-session-enhance/test/compact-summary-retry
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SUMMARY_SLOW_RETRY_ATTEMPTS,
  SUMMARY_TRANSIENT_RETRY_ATTEMPTS,
  createCompactionDriver,
  engineFor,
  installEagerSummarizer,
} from '../lib/compact/host.mjs';
import { isSessionReentryError, retryTransient } from '../lib/compact/overflow.mjs';
import { TIER } from '../lib/compact/tiers.mjs';

/** 构造 mock 插件上下文。 */
function makeCtx(services = {}) {
  const events = [];
  const cleanups = [];
  return {
    get: (name) => services[name],
    on: (name, handler, options) => {
      events.push({ name, handler, options });
      return () => {
        const index = events.findIndex((entry) => entry.handler === handler);
        if (index >= 0) events.splice(index, 1);
      };
    },
    effect: (factory) => {
      const dispose = factory();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
    logger: { info() {}, warn() {}, debug() {} },
    collected: { events, cleanups },
  };
}

/** 构造一个 agent（带 session 形状与 preset 服务解析所需的最小结构）。 */
function makeAgent(options = {}) {
  const session = {
    id: options.sessionId ?? 's1',
    requestContext: () => ({ contextWindow: options.contextWindow ?? 1_000_000 }),
    requestHeader: () => ({
      config: { maxTokens: options.maxTokens ?? 0 },
      provider: options.provider ?? 'sub2api',
      model: options.model ?? 'deepseek-flash',
      tools: options.tools,
    }),
    surface: { replaceGeneration: options.generation ?? 1 },
    append: () => ({ seq: 1 }),
  };
  return {
    session,
    ctx: { get: (name) => (options.agentServices ?? {})[name] },
    options: { provider: options.provider ?? 'sub2api', model: options.model ?? 'deepseek-flash' },
  };
}

/** 构造一个 compaction 引擎桩；`summarize` 的行为由 `summarize` 决定。 */
function makeEngine(options = {}) {
  const calls = { summarize: 0, compactIfNeeded: [] };
  const originalSummarize =
    options.summarize ??
    (async () => ({ summary: [{ type: 'text', text: 'summary' }], provider: 'p', model: 'm' }));
  return {
    config: { maxTokens: 0 },
    calls,
    summarize: async (input, agent, signal) => {
      calls.summarize += 1;
      return originalSummarize(input, agent, signal, calls.summarize);
    },
    compactIfNeeded: async (agent, trigger) => {
      calls.compactIfNeeded.push(trigger);
      return { shadowedSeqs: [1], shadowedTokenCount: 100 };
    },
    compactNow: async () => ({ shadowedSeqs: [1], shadowedTokenCount: 100 }),
  };
}

/** 构造驱动器环境。 */
function makeDriverEnvironment(options = {}) {
  let auto = options.auto !== false;
  let totalTokens = options.totalTokens ?? 0;
  let providerPressure = options.providerPressure;
  let turn = options.turn ?? 7;
  const engine = options.engine ?? makeEngine();
  const calls = { prune: 0, measure: 0 };
  const pruner = {
    pruneSession: () => {
      calls.prune += 1;
      return { pruned: [{}, {}], charsRemoved: 123 };
    },
  };
  const meter = {
    measure: () => {
      calls.measure += 1;
      return { totalTokens, baseline: { kind: options.baselineKind ?? 'usage' } };
    },
    estimateMessage: () => 10,
    ...(options.providerPressureEnabled === false
      ? {}
      : { contextPressure: () => ({ pressureTokens: providerPressure ?? totalTokens }) }),
  };
  const agents = {
    get: (id) => (id === env.agent?.session?.id ? env.agent : undefined),
    turnBoundaryOf: () => ({ turn }),
  };
  const services = {
    ...(options.withEngine === false ? {} : { compaction: engine }),
    toolResultPruner: pruner,
    tokenMeter: meter,
    agents,
    agentPresets: {
      serviceFor: (_agent, name) => (options.withEngine === false ? undefined : services[name]),
    },
    ...(options.services ?? {}),
  };
  const ctx = makeCtx(services);
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => auto, logger: ctx.logger });
  const env = {
    ctx,
    driver,
    engine,
    meter,
    calls,
    services,
    agent: undefined,
    setAuto: (value) => {
      auto = value;
    },
    setTotalTokens: (value) => {
      totalTokens = value;
    },
    setProviderPressure: (value) => {
      providerPressure = value;
    },
    setTurn: (value) => {
      turn = value;
    },
  };
  return env;
}

/** 让 onSessionEvent 里的 `void (async () => …)()` 跑完。 */
async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

// ---------------------------------------------------------------------------
// retryTransient 语义
// ---------------------------------------------------------------------------

test('1.41.0：retryTransient 快速暂时性失败会退避重试并最终成功', async () => {
  let calls = 0;
  const value = await retryTransient(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error('503 {"error":{"message":"Service temporarily unavailable"}}');
      return 'ok';
    },
    { sleep: async () => true },
  );
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
});

test('1.41.0：retryTransient 暂时性失败重试耗尽后抛出最后一个错误', async () => {
  let calls = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        calls += 1;
        throw new Error('429 Upstream rate limit exceeded');
      },
      { sleep: async () => true },
    ),
    /429/,
  );
  assert.equal(calls, SUMMARY_TRANSIENT_RETRY_ATTEMPTS);
});

test('1.41.0：retryTransient 不重试非暂时性错误（上下文超限/摘要无用）', async () => {
  for (const message of [
    'maximum context length is 1048576 tokens, but the prompt contains 1049061 input tokens',
    'summarization produced no text summary content',
  ]) {
    let calls = 0;
    await assert.rejects(
      retryTransient(
        async () => {
          calls += 1;
          throw new Error(message);
        },
        { sleep: async () => true },
      ),
      new RegExp(message.slice(0, 12)),
    );
    assert.equal(calls, 1, message);
  }
});

test('1.41.0：retryTransient 慢失败只再给一次机会（不把 2 分钟放大成 6 分钟）', async () => {
  let calls = 0;
  const clock = { time: 0 };
  await assert.rejects(
    retryTransient(
      async () => {
        calls += 1;
        clock.time += 60_000;
        throw new Error('503 Service temporarily unavailable');
      },
      { attempts: 3, slowAttempts: SUMMARY_SLOW_RETRY_ATTEMPTS, now: () => clock.time, sleep: async () => true },
    ),
    /503/,
  );
  assert.equal(calls, SUMMARY_SLOW_RETRY_ATTEMPTS);
});

test('1.41.0：retryTransient 在已 abort 时一次都不调用，退避期间取消则抛原错误', async () => {
  let calls = 0;
  const aborted = new AbortController();
  aborted.abort(new Error('cancelled by user'));
  await assert.rejects(
    retryTransient(
      async () => {
        calls += 1;
        throw new Error('503');
      },
      { signal: aborted.signal, sleep: async () => true },
    ),
    /cancelled by user/,
  );
  assert.equal(calls, 0);

  let retried = 0;
  const cancelling = new AbortController();
  await assert.rejects(
    retryTransient(
      async () => {
        retried += 1;
        throw new Error('503');
      },
      {
        signal: cancelling.signal,
        sleep: async () => {
          cancelling.abort(new Error('cancelled while waiting'));
          return false;
        },
      },
    ),
    /503/,
  );
  assert.equal(retried, 1);
});

// ---------------------------------------------------------------------------
// 摘要补丁端到端：单次摘要命中 503 → 重试后成功
// ---------------------------------------------------------------------------

test('1.41.0：引擎摘要补丁对 503 自动重试（此前一次失败=整次压缩失败）', async () => {
  const engine = makeEngine({
    summarize: async (_input, _agent, _signal, attempt) => {
      if (attempt === 1) throw new Error('503 {"error":{"message":"Service temporarily unavailable","type":"api_error"}}');
      return { summary: [{ type: 'text', text: 'recovered summary' }], provider: 'sub2api', model: 'deepseek-flash' };
    },
  });
  const env = makeDriverEnvironment({ auto: true, engine });
  const agent = makeAgent();
  env.driver.ensureSummarizer(agent);
  assert.equal(env.driver.diag().summarizerPatched >= 1, true, '补丁应已装在引擎上');

  const result = await env.engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
    agent,
    undefined,
  );
  assert.equal(result.summary[0].text, 'recovered summary');
  assert.equal(engine.calls.summarize, 2, '第一次 503 后应重试一次并成功');
});

// ---------------------------------------------------------------------------
// 推迟闸门：提供方确认超限 / 上次推迟未兑现 → 不再推迟
// ---------------------------------------------------------------------------

test('1.41.0：压力 85%（低于保命线）时第一次 pre-step 推迟，且标记 deferredPending', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000 });
  const agent = makeAgent();
  env.agent = agent;
  let nextCalled = 0;
  const decision = await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => {
    nextCalled += 1;
    return { kind: 'enter' };
  });
  assert.equal(nextCalled, 1);
  assert.equal(decision.kind, 'enter');
  assert.equal(env.engine.calls.compactIfNeeded.length, 0, '推迟时不应压缩');
  assert.equal(env.driver.statusFor(agent).deferredPending, true);
});

test('1.41.0：上一次推迟没兑现（回合被中止）时，下一次 pre-step 直接压缩', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000 });
  const agent = makeAgent();
  env.agent = agent;
  await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter' }));
  assert.equal(env.driver.statusFor(agent).deferredPending, true);

  const decision = await env.driver.runAutoTier(agent, { aborted: false }, 'pre-step');
  assert.equal(decision.tier, TIER.COMPACT);
  assert.equal(env.engine.calls.compactIfNeeded.length, 1, '第二次 pre-step 必须真的压缩');
  assert.equal(env.engine.calls.compactIfNeeded[0], 'pressure');
  assert.equal(env.driver.statusFor(agent).deferredPending, false);
});

test('1.41.0：收到 CONTEXT_WINDOW_EXCEEDED 后 pre-step 不再推迟（即使比例低于 0.9）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000 });
  const agent = makeAgent();
  env.agent = agent;
  env.driver.onSessionEvent(agent.session, {
    type: 'llm/retry',
    data: {
      turn: 7,
      retry: 1,
      failure: {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        message: "400 more tokens than this model's maximum context length allows",
      },
    },
  });
  await flushAsync();
  assert.equal(env.driver.statusFor(agent).providerOverflow, true);
  // 溢出监听本身会先压一次（context-overflow），随后 pre-step 不应再推迟。
  assert.equal(env.engine.calls.compactIfNeeded.length, 1);
  assert.equal(env.engine.calls.compactIfNeeded[0], 'context-overflow');

  const decision = await env.driver.runAutoTier(agent, { aborted: false }, 'pre-step');
  assert.equal(decision.tier, TIER.COMPACT);
  assert.notEqual(decision.reason, 'DEFERRED_TO_TURN_STOPPING', '不得再推迟');
  assert.equal(env.engine.calls.compactIfNeeded.length, 2, 'pre-step 必须真的压缩');
});

test('1.41.0：压缩成功后清掉 providerOverflow', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000 });
  const agent = makeAgent();
  env.agent = agent;
  env.driver.onSessionEvent(agent.session, {
    type: 'llm/retry',
    data: { turn: 7, retry: 1, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'over' } },
  });
  await flushAsync();
  await env.driver.runAutoTier(agent, { aborted: false }, 'pre-step');
  assert.equal(env.driver.statusFor(agent).providerOverflow, false);
});

// ---------------------------------------------------------------------------
// 溢出恢复的诊断可见性 + 引擎解析兜底
// ---------------------------------------------------------------------------

test('1.41.0：溢出恢复拿不到 compaction 引擎时不再静默（计数与最近错误可见）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000, withEngine: false });
  const agent = makeAgent();
  env.agent = agent;
  env.driver.onSessionEvent(agent.session, {
    type: 'llm/retry',
    data: { turn: 7, retry: 1, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'over' } },
  });
  await flushAsync();
  const diag = env.driver.diag();
  assert.equal(diag.overflowSeen, 1);
  assert.equal(diag.overflowAttempted, 1);
  assert.equal(diag.overflowFailed, 1);
  assert.match(diag.overflowLastError, /no compaction engine/i);
});

test('1.41.0：engineFor 依次尝试 preset / agent ctx / Host 平面，最后才放弃', () => {
  const engine = makeEngine();
  const agent = makeAgent({ agentServices: { compaction: engine } });
  const presetCtx = makeCtx({ agentPresets: { serviceFor: () => engine } });
  assert.equal(engineFor(presetCtx, agent), engine);

  const agentCtx = makeCtx({});
  assert.equal(engineFor(agentCtx, agent), engine);

  const hostCtx = makeCtx({ compaction: engine });
  const bareAgent = makeAgent();
  assert.equal(engineFor(hostCtx, bareAgent), engine);

  const noneCtx = makeCtx({});
  assert.equal(engineFor(noneCtx, bareAgent), undefined);
});

test('1.41.1：onSessionEvent 不在 append 发布窗口内同步压缩（推迟到宏任务）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000 });
  const agent = makeAgent();
  env.agent = agent;
  env.driver.onSessionEvent(agent.session, {
    type: 'llm/retry',
    data: { turn: 7, retry: 1, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'over' } },
  });
  // 同步阶段只能做状态标记；写会话的压缩必须等到发布窗口之外。
  assert.equal(env.engine.calls.compactIfNeeded.length, 0, '不得在监听器同步栈里压缩');
  assert.equal(env.driver.statusFor(agent).providerOverflow, true);
  await flushAsync();
  assert.equal(env.engine.calls.compactIfNeeded.length, 1, '宏任务里应真正执行压缩');
});

test('1.41.1：Session 重入保护错误被单独识别并计数（不再只剩不可见 warn）', async () => {
  const engine = makeEngine();
  engine.compactIfNeeded = async () => {
    throw new Error('session append cannot reenter while another append is being published');
  };
  const env = makeDriverEnvironment({ auto: true, totalTokens: 850_000, engine });
  const agent = makeAgent();
  env.agent = agent;
  env.driver.onSessionEvent(agent.session, {
    type: 'llm/retry',
    data: { turn: 7, retry: 1, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'over' } },
  });
  await flushAsync();
  const diag = env.driver.diag();
  assert.equal(diag.overflowAttempted, 1);
  assert.equal(diag.overflowFailed, 1);
  assert.equal(diag.overflowReentry, 1, '重入错误应单独计数');
  assert.match(diag.overflowLastError, /session append reentry/);
  assert.equal(isSessionReentryError(new Error('session append cannot reenter while another append is being published')), true);
  assert.equal(isSessionReentryError(new Error('maximum context length exceeded')), false);
  assert.equal(isSessionReentryError(null), false);
});

test('1.41.1：installEagerSummarizer 在 compaction 就绪时给 Host 引擎装补丁（apply 层）', () => {
  const hostEngine = makeEngine();
  const scopedEngine = makeEngine();
  const injectCallbacks = [];
  const ctx = makeCtx({
    compaction: hostEngine,
    agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? scopedEngine : undefined) },
    toolResultPruner: { pruneSession: () => ({ pruned: [] }) },
    tokenMeter: { measure: () => ({ totalTokens: 0 }) },
  });
  // 模拟 Cordis ctx.inject：记录回调，等测试显式触发（服务就绪）。
  ctx.inject = (names, callback) => {
    injectCallbacks.push({ names, callback });
    return () => {};
  };
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, logger: ctx.logger });
  driver.attach();
  installEagerSummarizer(ctx, driver, ctx.logger);
  assert.equal(injectCallbacks.length, 1, 'apply 层应等待 compaction 服务');
  assert.deepEqual(injectCallbacks[0].names, ['compaction']);
  assert.equal(driver.diag().summarizerPatched, 0, '服务未就绪时不应提前装');

  // 服务就绪：注入回调收到 scoped ctx（compaction 实例），effect 立即执行。
  const scopedEffects = [];
  const scopedCtx = {
    compaction: hostEngine,
    effect: (factory) => {
      scopedEffects.push(factory);
      const dispose = factory();
      return () => (typeof dispose === 'function' ? dispose() : undefined);
    },
  };
  injectCallbacks[0].callback(scopedCtx);
  assert.equal(scopedEffects.length, 1);
  assert.equal(driver.diag().summarizerPatched >= 1, true, 'Host 平面引擎应被装上补丁');
});

test('1.41.0：agent/created 时给该 agent 可见的引擎装上补丁', () => {
  const hostEngine = makeEngine();
  const scopedEngine = makeEngine();
  const ctx = makeCtx({
    compaction: hostEngine,
    agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? scopedEngine : undefined) },
    toolResultPruner: { pruneSession: () => ({ pruned: [] }) },
    tokenMeter: { measure: () => ({ totalTokens: 0 }) },
  });
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, logger: ctx.logger });
  driver.attach();
  const created = ctx.collected.events.find((entry) => entry.name === 'agent/created');
  assert.ok(created, '应注册 agent/created 监听');
  const agent = makeAgent();
  created.handler({ agent });
  assert.equal(driver.diag().summarizerPatched >= 1, true, 'agent/created 时应给 agent 可见的引擎补装');
});
