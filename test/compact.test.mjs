/**
 * 分级压缩的离线测试：纯决策逻辑 + Host 驱动器（mock ctx，不碰真实 DSH 运行时）。
 *
 * @module dsh-session-enhance/test/compact
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_AUTO_FAILURE_LIMIT,
  DEFAULT_COMPACT_RATIO,
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_PRUNE_RATIO,
  DEFAULT_WARNING_RATIO,
  TIER,
  effectiveWindow,
  formatRatio,
  normalizeRatio,
  pressureBudget,
  resolveTier
} from '../lib/compact/tiers.mjs';
import { OVERFLOW_FALLBACK_RETRIES, createCompactionDriver } from '../lib/compact/host.mjs';
import { readOption } from '../lib/compact/options.mjs';

/** 构造一个 agent（带 preset 服务解析所需的 ctx）。 */
function makeAgent(options = {}) {
  const generation = options.generation ?? 1;
  return {
    session: {
      id: 's1',
      requestContext: () => ({ contextWindow: options.contextWindow ?? 1_000_000 }),
      requestHeader: () => ({ config: { maxTokens: options.maxTokens ?? 0 } }),
      surface: { replaceGeneration: generation }
    },
    ctx: { get: () => undefined }
  };
}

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
    collected: { events, cleanups }
  };
}

test('tiers：normalizeRatio 只接受 (0,1]', () => {
  assert.equal(normalizeRatio(0.5, 0.8), 0.5);
  assert.equal(normalizeRatio(1, 0.8), 1);
  assert.equal(normalizeRatio(0, 0.8), 0.8);
  assert.equal(normalizeRatio(-1, 0.8), 0.8);
  assert.equal(normalizeRatio(2, 0.8), 0.8);
  assert.equal(normalizeRatio('0.5', 0.8), 0.8);
  assert.equal(normalizeRatio(undefined, 0.8), 0.8);
});

test('tiers：effectiveWindow = 模型窗口（rc.1 不再扣输出预留）', () => {
  assert.equal(effectiveWindow({ contextWindow: 1_000, maxTokens: 200 }), 1_000);
  assert.equal(effectiveWindow({ contextWindow: 1_000 }), 1_000);
  assert.equal(effectiveWindow({ contextWindow: 100, maxTokens: 500 }), 100);
  assert.equal(effectiveWindow({}), undefined);
  assert.equal(effectiveWindow({ contextWindow: 0 }), undefined);
  assert.equal(DEFAULT_HEADROOM_TOKENS, 32_768, 'rc.1 官方默认 headroomTokens');
});

test('tiers：resolveTier 在两级阈值处切换（1M 窗口，余量不构成约束）', () => {
  const base = { contextWindow: 1_000_000, maxTokens: 0 };
  // rc.1：压力预算 = 1,000,000 − headroom 32,768 = 967,232；阈值取 min(窗口×比例, 预算)。
  // 插件自有比例 0.6 / 0.8（显式覆盖；官方默认 thresholdRatio 是 0.9）。
  assert.equal(resolveTier({ ...base, totalTokens: 599_999 }).tier, TIER.NONE);
  assert.equal(resolveTier({ ...base, totalTokens: 600_000 }).tier, TIER.PRUNE);
  assert.equal(resolveTier({ ...base, totalTokens: 799_999 }).tier, TIER.PRUNE);
  assert.equal(resolveTier({ ...base, totalTokens: 800_000 }).tier, TIER.COMPACT);
  assert.equal(resolveTier({ ...base, totalTokens: 1_000_000 }).tier, TIER.COMPACT);
  // 阈值本身也暴露出来（客户端 tooltip 用）。
  assert.equal(resolveTier({ ...base, totalTokens: 0 }).pruneThresholdTokens, 600_000);
  assert.equal(resolveTier({ ...base, totalTokens: 0 }).compactThresholdTokens, 800_000);
});

test('tiers：阈值按 rc.1 官方公式被 headroom 夹住（小窗口）', () => {
  // rc.1 官方：threshold = floor(min(W × ratio, W − headroomTokens))，不再扣输出/摘要预留。
  // 128k 窗口、默认 headroom 32,768 → 预算 95,232；L2 0.8 的上限 102,400 被压到 95,232；
  // L1 0.6 = 76,800 仍低于预算，所以两级不同。
  const small = { contextWindow: 128_000, maxTokens: 8_000 };
  assert.equal(pressureBudget(small), 95_232);
  assert.equal(resolveTier({ ...small, totalTokens: 76_799 }).tier, TIER.NONE);
  assert.equal(resolveTier({ ...small, totalTokens: 76_800 }).tier, TIER.PRUNE);
  assert.equal(resolveTier({ ...small, totalTokens: 95_231 }).tier, TIER.PRUNE);
  assert.equal(resolveTier({ ...small, totalTokens: 95_232 }).tier, TIER.COMPACT);
  assert.equal(resolveTier({ ...small, totalTokens: 0 }).compactThresholdTokens, 95_232);
  assert.equal(resolveTier({ ...small, totalTokens: 0 }).pruneThresholdTokens, 76_800);
  // 引擎显式 headroomTokens 覆盖时按覆盖值算：128k − 2048 = 125,952，0.8 比例重新成为约束。
  assert.equal(pressureBudget({ contextWindow: 128_000, headroomTokens: 2_048 }), 125_952);
  assert.equal(
    resolveTier({ ...small, headroomTokens: 2_048, totalTokens: 0 }).compactThresholdTokens,
    102_400,
  );
  const big = resolveTier({ contextWindow: 1_000_000, maxTokens: 0, totalTokens: 0 });
  assert.equal(big.compactThresholdTokens, 800_000);
});

test('tiers：窗口小于压缩余量时返回 NO_PRESSURE_BUDGET（不压缩，而不是永远压）', () => {
  const decision = resolveTier({ contextWindow: 30_000, maxTokens: 0, totalTokens: 28_000 });
  assert.equal(decision.tier, TIER.NONE);
  assert.equal(decision.reason, 'NO_PRESSURE_BUDGET');
});

test('tiers：pruneRatio ≥ compactRatio 时收敛到 compact（保证 L1 一定先于 L2）', () => {
  const decision = resolveTier({
    contextWindow: 1_000_000,
    maxTokens: 0,
    totalTokens: 0,
    pruneRatio: 0.95,
    compactRatio: 0.5
  });
  assert.equal(decision.pruneRatio, 0.5);
  assert.equal(decision.compactRatio, 0.5);
});

test('tiers：窗口/用量缺失时返回 none', () => {
  assert.equal(resolveTier({ totalTokens: 900_000 }).tier, TIER.NONE);
  assert.equal(resolveTier({ totalTokens: 900_000 }).reason, 'NO_WINDOW');
  assert.equal(resolveTier({ contextWindow: 1_000_000 }).tier, TIER.NONE);
  assert.equal(resolveTier({ contextWindow: 1_000_000 }).reason, 'NO_MEASUREMENT');
  assert.equal(resolveTier({ totalTokens: 900_000, contextWindow: 1_000_000 }).ratio, 0.9);
  assert.equal(formatRatio(0.624), '62.4%');
  assert.equal(formatRatio(undefined), '—');
});

test('options：readOption 兼容 volatile 引用与普通值', () => {
  const live = { value: false, get() { return this.value; } };
  assert.equal(readOption({ autoCompact: live }, 'autoCompact', true), false);
  live.value = true;
  assert.equal(readOption({ autoCompact: live }, 'autoCompact', false), true);
  assert.equal(readOption({ autoCompact: true }, 'autoCompact', false), true);
  assert.equal(readOption({}, 'autoCompact', false), false);
  assert.equal(readOption(undefined, 'autoCompact', true), true);
  assert.equal(readOption({ autoCompact: null }, 'autoCompact', 'fallback'), 'fallback');
});

/** 构造一个带引擎/pruner/meter 的驱动器环境。 */
function makeDriverEnvironment(options = {}) {
  let auto = options.auto === true;
  let totalTokens = options.totalTokens ?? 0;
  let providerPressure = options.providerPressure;
  const calls = { prune: 0, compactIfNeeded: [], compactNow: 0, measure: 0 };
  const engine = {
    compactIfNeeded: async (agent, trigger, signal) => {
      calls.compactIfNeeded.push({ trigger, signal });
      if (options.compactResult === null) return null;
      return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4_200 };
    },
    compactNow: async () => {
      calls.compactNow += 1;
      return { shadowedSeqs: [1], shadowedTokenCount: 1 };
    }
  };
  const pruner = {
    pruneSession: () => {
      calls.prune += 1;
      return { pruned: [{}, {}], charsRemoved: 123 };
    }
  };
  const meter = {
    measure: () => {
      calls.measure += 1;
      return { totalTokens, baseline: { kind: options.baselineKind ?? 'usage' } };
    },
    ...(options.providerPressureEnabled === false
      ? {}
      : {
          contextPressure: () => ({ pressureTokens: providerPressure })
        })
  };
  const services = {
    compaction: engine,
    toolResultPruner: pruner,
    tokenMeter: meter,
    ...(options.services ?? {}),
    // `agents` 只在测「修剪必须先有开放 turn」时注入；省略时 serviceOf 返回 undefined，
    // 驱动器的 isTurnOpen 回退为 true（保持既有用例的行为）。
    ...(options.agents === undefined ? {} : { agents: options.agents }),
    agentPresets: {
      serviceFor: (_agent, name) => services[name]
    }
  };
  const ctx = makeCtx(services);
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => auto, logger: ctx.logger });
  return {
    ctx,
    driver,
    engine,
    pruner,
    meter,
    calls,
    setAuto: (value) => {
      auto = value;
    },
    setTotalTokens: (value) => {
      totalTokens = value;
    },
    setProviderPressure: (value) => {
      providerPressure = value;
    }
  };
}

test('driver：开关关闭时 pre-step 不测量、不压缩、不修剪，且总是 next()', async () => {
  const env = makeDriverEnvironment({ auto: false, totalTokens: 900_000 });
  const agent = makeAgent();
  let nextCalled = 0;
  const decision = await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => {
    nextCalled += 1;
    return { kind: 'enter', messages: [] };
  });
  assert.equal(nextCalled, 1);
  assert.equal(decision.kind, 'enter');
  assert.equal(env.calls.measure, 0);
  assert.equal(env.calls.prune, 0);
  assert.equal(env.calls.compactIfNeeded.length, 0);
});

test('driver：开关打开且低于 L1 阈值时什么也不做', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 100 });
  const agent = makeAgent();
  await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  assert.equal(env.calls.prune, 0);
  assert.equal(env.calls.compactIfNeeded.length, 0);
});

test('driver：L1 区间只做一次批量修剪（不调模型）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 650_000 });
  const agent = makeAgent();
  const outcome = await env.driver.runAutoTier(agent, { aborted: false });
  assert.equal(outcome.tier, TIER.PRUNE);
  assert.equal(outcome.pruned, 2);
  assert.equal(outcome.charsRemoved, 123);
  assert.equal(env.calls.prune, 1);
  assert.equal(env.calls.compactIfNeeded.length, 0);
});

test('driver：L2 区间走官方 compactIfNeeded("pressure")（修剪+摘要同一事务）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 900_000 });
  const agent = makeAgent();
  const outcome = await env.driver.runAutoTier(agent, { aborted: false });
  assert.equal(outcome.tier, TIER.COMPACT);
  assert.equal(outcome.compacted, true);
  assert.equal(env.calls.compactIfNeeded.length, 1);
  assert.equal(env.calls.compactIfNeeded[0].trigger, 'pressure');
  // 不直接调用 pruner：官方 compactPressure 会在同一事务里先剪枝。
  assert.equal(env.calls.prune, 0);
});

test('driver：pre-step 内异常被吞掉，仍然 next()（宿主不兜异常）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 900_000 });
  env.engine.compactIfNeeded = async () => {
    throw new Error('boom');
  };
  const agent = makeAgent();
  let nextCalled = 0;
  const decision = await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => {
    nextCalled += 1;
    return { kind: 'enter', messages: [] };
  });
  assert.equal(nextCalled, 1);
  assert.equal(decision.kind, 'enter');
});

/** 造一个 `agent/request-finish` payload（rc.1 字段）。 */
function finishPayload(agent, reason, overrides = {}) {
  return {
    agent,
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: { provider: 'test', model: 'test-model' },
    reason,
    startTime: 1,
    endTime: 2,
    retryPolicy: undefined,
    signal: { aborted: overrides.signalAborted === true },
  };
}

test('driver：规范 CONTEXT_WINDOW_EXCEEDED 委托官方（下游返回 retry 时原样透传、不重复压缩）', async () => {
  const env = makeDriverEnvironment({ auto: true });
  const agent = makeAgent({ generation: 1 });
  const payload = finishPayload(agent, { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } });
  const result = await env.driver.onRequestFinish(payload, async () => ({ kind: 'retry' }));
  assert.deepEqual(result, { kind: 'retry' });
  assert.equal(env.calls.compactIfNeeded.length, 0, '插件不得重复官方溢出恢复');
  assert.equal(env.driver.statusFor(agent).providerOverflow, true);
  const diag = env.driver.diag();
  assert.equal(diag.overflowSeen, 1);
  assert.equal(diag.overflowDelegated, 1);
  assert.equal(diag.overflowAttempted, 0);
});

test('driver：规范 CONTEXT_WINDOW_EXCEEDED 下游未处理时插件也不兜底（官方拥有该 code 的预算）', async () => {
  const env = makeDriverEnvironment({ auto: false });
  const agent = makeAgent();
  let nextCalled = 0;
  const result = await env.driver.onRequestFinish(
    finishPayload(agent, { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }),
    async () => {
      nextCalled += 1;
      return undefined;
    }
  );
  assert.equal(nextCalled, 1);
  assert.equal(result, undefined);
  assert.equal(env.calls.compactIfNeeded.length, 0);
  assert.equal(env.driver.diag().overflowDelegated, 1);
  assert.equal(env.driver.diag().overflowAttempted, 0);
});

test('driver：非规范 code + 超限文案由插件兜底一次（表层推进后返回 retry，仍服从 autoCompact=false）', async () => {
  const env = makeDriverEnvironment({ auto: false });
  const agent = makeAgent({ generation: 1 });
  env.engine.compactIfNeeded = async (_agent, trigger) => {
    env.calls.compactIfNeeded.push({ trigger });
    agent.session.surface.replaceGeneration += 1;
    return { shadowedSeqs: [1], shadowedTokenCount: 10 };
  };
  const payload = finishPayload(agent, {
    kind: 'error',
    failure: {
      code: 'INVALID_REQUEST',
      status: 400,
      message: 'Input too long: model limit 1048576 tokens, requested 1052445 tokens',
    },
  });
  const first = await env.driver.onRequestFinish(payload, async () => undefined);
  assert.deepEqual(first, { kind: 'retry' });
  assert.equal(env.calls.compactIfNeeded.length, 1);
  assert.equal(env.calls.compactIfNeeded[0].trigger, 'context-overflow');
  // 每个 agent 只兜底一次（成功响应或 agent 空闲时重置）。
  let nextCalled = 0;
  const second = await env.driver.onRequestFinish(payload, async () => {
    nextCalled += 1;
    return undefined;
  });
  assert.equal(nextCalled, 1);
  assert.equal(second, undefined);
  assert.equal(env.calls.compactIfNeeded.length, 1);
  assert.equal(env.driver.diag().overflowAttempted, 1);
  // 成功响应（stop / tool-calls）重置兜底计数。
  await env.driver.onRequestFinish(
    finishPayload(agent, { kind: 'stop' }),
    async () => undefined
  );
  const third = await env.driver.onRequestFinish(payload, async () => undefined);
  assert.deepEqual(third, { kind: 'retry' });
  assert.equal(env.calls.compactIfNeeded.length, 2);
});

test('driver：aborted 终点（含 signal 已中止）不重试、不压缩', async () => {
  const env = makeDriverEnvironment({ auto: true });
  const agent = makeAgent({ generation: 1 });
  env.engine.compactIfNeeded = async () => {
    agent.session.surface.replaceGeneration += 1;
    return { shadowedSeqs: [1], shadowedTokenCount: 10 };
  };
  const overflowText = {
    code: 'INVALID_REQUEST',
    message: 'Input too long: model limit 1000 tokens, requested 2000 tokens',
  };
  const abortedFinish = await env.driver.onRequestFinish(
    finishPayload(agent, { kind: 'aborted', failure: overflowText }),
    async () => undefined
  );
  assert.equal(abortedFinish, undefined);
  // 官方对 aborted 结束的规范 code 仍可处理；插件兜底只对 error 生效。
  const abortedSignal = await env.driver.onRequestFinish(
    finishPayload(agent, { kind: 'error', failure: overflowText }, { signalAborted: true }),
    async () => undefined
  );
  assert.equal(abortedSignal, undefined);
  assert.equal(env.calls.compactIfNeeded.length, 0);
});

test('driver：非规范超限文案兜底在引擎空转 / 抛错 / 表层未前进时交回下游', async () => {
  const payloadFailure = {
    code: 'INVALID_REQUEST',
    status: 400,
    message: "The input is longer than the model's context length",
  };
  // 引擎返回 null（空转）
  const envNull = makeDriverEnvironment({ auto: false });
  envNull.engine.compactIfNeeded = async () => null;
  assert.equal(
    await envNull.driver.onRequestFinish(
      finishPayload(makeAgent(), { kind: 'error', failure: payloadFailure }),
      async () => undefined
    ),
    undefined
  );
  assert.equal(envNull.driver.diag().overflowAttempted, 1);
  assert.equal(envNull.driver.diag().overflowEmpty, 1);
  // 引擎抛错
  const envThrow = makeDriverEnvironment({ auto: false });
  envThrow.engine.compactIfNeeded = async () => {
    throw new Error('boom');
  };
  assert.equal(
    await envThrow.driver.onRequestFinish(
      finishPayload(makeAgent(), { kind: 'error', failure: payloadFailure }),
      async () => undefined
    ),
    undefined
  );
  assert.equal(envThrow.driver.diag().overflowFailed, 1);
  assert.match(envThrow.driver.diag().overflowLastError, /boom/);
  // 表层未前进（replaceGeneration 不变）
  const envNoProgress = makeDriverEnvironment({ auto: false });
  envNoProgress.engine.compactIfNeeded = async () => ({ shadowedSeqs: [], shadowedTokenCount: 0 });
  assert.equal(
    await envNoProgress.driver.onRequestFinish(
      finishPayload(makeAgent({ generation: 3 }), { kind: 'error', failure: payloadFailure }),
      async () => undefined
    ),
    undefined
  );
  assert.equal(envNoProgress.driver.diag().overflowEmpty, 1);
});

test('driver：暂时性失败连续 3 次后熔断，空闲（轮结束）后重置', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 900_000 });
  const agent = makeAgent();
  let attempts = 0;
  env.engine.compactIfNeeded = async () => {
    attempts += 1;
    // 1.42.0：确定性失败第一次就进入冷却（见 compact-summary-cap 的用例）；
    // 这里的「3 次熔断 + 空闲重置」语义针对**暂时性**失败（429/503）。
    throw new Error('503 {"error":{"message":"Service temporarily unavailable"}}');
  };

  // 前三次都会真正尝试（每次内部还有有界重试），每次都被 onPreStep 吞掉（不抛给宿主）。
  for (let index = 0; index < 3; index += 1) {
    await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  }
  assert.ok(attempts >= 3, `引擎至少被调用 ${attempts} 次`);
  assert.equal(env.driver.statusFor(agent).breakerOpen, true);
  assert.equal(env.driver.statusFor(agent).autoFailures, 3);
  assert.equal(env.driver.statusFor(agent).lastFailureKind, 'transient');
  assert.equal(env.driver.statusFor(agent).cooldownUntil, null, '暂时性失败不设冷却');

  // 熔断后第 4 次不再调用引擎。
  const before = attempts;
  await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  assert.equal(attempts, before);
  assert.equal(env.driver.statusFor(agent).breakerOpen, true);

  // 一轮结束（idle）后重置，下一轮重新给机会（暂时性失败才这样）。
  env.driver.onStatus({ agent, status: 'idle' });
  assert.equal(env.driver.statusFor(agent).breakerOpen, false);
  assert.equal(env.driver.statusFor(agent).autoFailures, 0);
});

test('driver：自动压缩成功后清零失败计数', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 900_000 });
  const agent = makeAgent();
  let shouldFail = true;
  env.engine.compactIfNeeded = async () => {
    if (shouldFail) throw new Error('503 {"error":{"message":"Service temporarily unavailable"}}');
    return { shadowedSeqs: [1, 2], shadowedTokenCount: 100 };
  };
  for (let index = 0; index < 2; index += 1) {
    await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  }
  assert.equal(env.driver.statusFor(agent).autoFailures, 2);
  shouldFail = false;
  await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  assert.equal(env.driver.statusFor(agent).autoFailures, 0);
  assert.equal(env.driver.statusFor(agent).breakerOpen, false);
});

test('driver：statusFor 给出有效窗口、熔断状态与最近决策', () => {
  const env = makeDriverEnvironment({ auto: true });
  const agent = makeAgent({ contextWindow: 1_000, maxTokens: 200 });
  assert.equal(env.driver.effectiveWindowFor(agent), 1_000);
  const status = env.driver.statusFor(agent);
  assert.equal(status.autoFailures, 0);
  assert.equal(status.breakerOpen, false);
  assert.equal(status.effectiveWindow, 1_000);
  assert.equal(status.lastPruned, 0);
  // 小窗口下预算被 headroom 吃光：明确给出 NO_PRESSURE_BUDGET，而不是假装「没压力」。
  assert.equal(status.lastDecision.tier, TIER.NONE);
  assert.equal(status.lastDecision.reason, 'NO_PRESSURE_BUDGET');
  assert.equal(status.lastDecision.window, 1_000);
});

test('driver：autoCompact 关闭时 statusFor 明确回答 AUTO_OFF（为什么没压）', () => {
  const env = makeDriverEnvironment({ auto: false });
  const agent = makeAgent();
  const status = env.driver.statusFor(agent);
  assert.equal(status.lastDecision.tier, TIER.NONE);
  assert.equal(status.lastDecision.reason, 'AUTO_OFF');
});

test('driver：仲裁器三态 —— 关=交还官方、开+外部=让路、开+插件自己=放行', async () => {
  const env = makeDriverEnvironment({ auto: false, totalTokens: 900_000 });
  const agent = makeAgent();
  const original = env.engine.compactIfNeeded;
  // 第一次 pre-step 会安装仲裁器。
  await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  assert.notEqual(env.engine.compactIfNeeded, original);
  // ① 关闭时：pressure 路径**转发给官方**（5.3.0 之前这里返回 null，等于把官方兜底关掉）。
  const offPressure = await env.engine.compactIfNeeded(agent, 'pressure', { aborted: false });
  assert.equal(offPressure.shadowedTokenCount, 4_200);
  assert.equal(env.calls.compactIfNeeded.length, 1);
  // ② 关闭时：溢出恢复仍放行（安全网）。
  const overflow = await env.engine.compactIfNeeded(agent, 'context-overflow', { aborted: false });
  assert.equal(overflow.shadowedTokenCount, 4_200);
  // ③ 打开后：外部（官方 listener）的 pressure 调用被让路 → null。
  env.setAuto(true);
  assert.equal(await env.engine.compactIfNeeded(agent, 'pressure', { aborted: false }), null);
  // ④ 打开后：插件自己的 L2 调用必须放行（否则自己把自己拦住）。
  const own = await env.driver.runAutoTier(agent, { aborted: false });
  assert.equal(own.tier, TIER.COMPACT);
  assert.equal(own.compacted, true);
  // ⑤ 卸载后恢复原方法。
  for (const dispose of env.driver.attach()) dispose();
  assert.equal(env.engine.compactIfNeeded, original);
});

test('driver：pruneAll / describe / diag 的稳定形状', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 0 });
  const agent = makeAgent();
  // 不带决策 → 回退官方全量修剪（兼容旧调用方）。
  assert.deepEqual(env.driver.pruneAll(agent), {
    available: true,
    pruned: 2,
    charsRemoved: 123,
    selective: false
  });
  assert.deepEqual(env.driver.describe(), {
    autoCompact: true,
    pruneRatio: DEFAULT_PRUNE_RATIO,
    compactRatio: DEFAULT_COMPACT_RATIO,
    warningRatio: DEFAULT_WARNING_RATIO,
    headroomTokens: DEFAULT_HEADROOM_TOKENS,
    autoFailureLimit: DEFAULT_AUTO_FAILURE_LIMIT,
    overflowFallbackRetries: OVERFLOW_FALLBACK_RETRIES,
    // 1.42.0：摘要 effort 可配置（默认 low）。
    summaryReasoningEffort: 'low',
    // 分块摘要预算的摘要输出预留下限（不参与触发阈值）。
    summaryReserveTokens: 16_384
  });
  const diag = env.driver.diag();
  assert.equal(diag.hasCompaction, true);
  assert.equal(diag.hasPruner, true);
  assert.equal(diag.hasTokenMeter, true);
  assert.equal(typeof diag.guardedEngines, 'number');
  // 1.42.0：压缩计数与最近失败原文进入 diag。
  assert.equal(diag.l2Attempts, 0);
  assert.equal(diag.l2Failures, 0);
  assert.equal(diag.lastFailure, null);
  assert.equal(typeof diag.summaryReasoningEffort, 'string');
});

test('driver：pruneIfNeeded 在压力未达 L1 阈值时跳过修剪（不再「先剪后失败」）', () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 100 });
  const agent = makeAgent();
  const outcome = env.driver.pruneIfNeeded(agent);
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.pruned, 0);
  assert.equal(outcome.reason, 'BELOW_PRUNE_RATIO');
  // 关键：一次 pruner 都没调用 —— 这就是 R7 的修复点。
  assert.equal(env.calls.prune, 0);
});

test('driver：pruneIfNeeded 在压力达 L1 阈值时按需修剪', () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 650_000 });
  const agent = makeAgent();
  const outcome = env.driver.pruneIfNeeded(agent);
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.pruned, 2);
  assert.equal(env.calls.prune, 1);
});

/** 构造一个可被「按需修剪」驱动的假会话（只实现 pruneSelective 用到的方法）。 */
function makePrunableSession(entries) {
  const events = new Map();
  const appended = [];
  let seq = 100;
  for (const entry of entries) {
    events.set(entry.seq, {
      seq: entry.seq,
      type: 'tool/result',
      data: { message: { role: 'tool', content: [{ type: 'text', text: entry.text }] } }
    });
  }
  return {
    appended,
    requestContext: () => ({ contextWindow: 1_000_000 }),
    requestHeader: () => ({ config: { maxTokens: 0 } }),
    get surface() {
      return { nodes: [...events.keys()] };
    },
    eventAt: (target) => events.get(target),
    deriveEventMessage: (event) => event.data.message,
    append: (type, data, options) => {
      const next = { seq, type, data, ...options };
      appended.push(next);
      seq += 1;
      return next;
    }
  };
}

test('driver：按需修剪从新到旧剪，省够就停（不碰更早的节点）', () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 650_000 });
  const agent = makeAgent();
  // 三个超预算工具结果：seq 1（最早）、2、3（最新）。
  const session = makePrunableSession([
    { seq: 1, text: 'a'.repeat(20_000) },
    { seq: 2, text: 'b'.repeat(20_000) },
    { seq: 3, text: 'c'.repeat(20_000) }
  ]);
  agent.session = session;
  // pruneContent：砍到只剩 100 字符（省 19,900 字符 ≈ 4,975 tokens）。
  env.pruner.pruneContent = (blocks) => [{ type: 'text', text: blocks[0].text.slice(0, 100) }];
  env.meter.estimateMessage = (message) => message.content[0].text.length;

  const outcome = env.driver.runAutoTier(agent, { aborted: false });
  return outcome.then((decision) => {
    assert.equal(decision.tier, TIER.PRUNE);
    // 只需要省 650,000 − 600,000 = 50,000 tokens；一个节点只省 ~19,900，
    // 所以会继续剪到够为止，但**从最新开始**：先 3、再 2、再 1。
    const replaced = session.appended.filter((event) => event.surfaceOp !== undefined).map((event) => event.surfaceOp.startSeq);
    assert.deepEqual(replaced, [3, 2, 1]);
    // 每个替换前都有一条影子价格事件（否则会话会拒绝写入）。
    const shadowPrices = session.appended.filter((event) => event.type === 'compaction/prune');
    assert.equal(shadowPrices.length, replaced.length);
    assert.equal(shadowPrices[0].data.shadowedSeqs[0], 3);
    // 不再回退到官方全量修剪。
    assert.equal(env.calls.prune, 0);
  });
});

test('driver：按需修剪省够目标后停止（不把更早节点也剪掉）', () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 620_000 });
  const agent = makeAgent();
  const session = makePrunableSession([
    { seq: 1, text: 'a'.repeat(20_000) },
    { seq: 2, text: 'b'.repeat(20_000) }
  ]);
  agent.session = session;
  // 每个节点省 10,000 tokens；目标只差 20,000 → 剪两个刚好够，但不该再往下剪（没有第三个）。
  env.pruner.pruneContent = (blocks) => [{ type: 'text', text: blocks[0].text.slice(0, 10_000) }];
  env.meter.estimateMessage = (message) => message.content[0].text.length;

  return env.driver.runAutoTier(agent, { aborted: false }).then(() => {
    const replaced = session.appended
      .filter((event) => event.surfaceOp !== undefined)
      .map((event) => event.surfaceOp.startSeq);
    assert.deepEqual(replaced, [2, 1]);
  });
});

// ── 回归：修剪必须落在开放 turn 内 ────────────────────────────────────────────
//
// 真实事故（2026-11-13）：手动压缩在 `turn/end` 之后跑，把 7 对
// `compaction/prune` + `tool/result(surfaceOp: replace)` append 到 turn 之外，
// DSH 重放校验报 `SessionFormatError: tool/result replacement is outside an open turn`，
// 整份会话日志被判 corrupt —— 历史读不出来、会话也无法冷恢复。

/** 造一个「turn 是否开放」可控的 agents 服务。 */
function makeAgents({ turnOpen }) {
  return {
    turnBoundaryOf: () => ({
      openTurnStartSeq: turnOpen ? 100 : null,
      lastStepStartSeq: 100,
      lastStepBoundary: { kind: turnOpen ? 'start' : 'end', seq: 100 },
      lastTurn: 11
    })
  };
}

/** 造一份「压力已达 L1、且有可剪工具结果」的环境。 */
function makePrunableEnvironment({ turnOpen }) {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 650_000, agents: makeAgents({ turnOpen }) });
  const agent = makeAgent();
  const session = makePrunableSession([{ seq: 1, text: 'a'.repeat(20_000) }]);
  agent.session = session;
  env.pruner.pruneContent = (blocks) => [{ type: 'text', text: blocks[0].text.slice(0, 100) }];
  env.meter.estimateMessage = (message) => message.content[0].text.length;
  return { env, agent, session };
}

test('driver：turn 已关闭时拒绝修剪（否则日志会被写坏）', async () => {
  const { env, agent, session } = makePrunableEnvironment({ turnOpen: false });

  const decision = await env.driver.runAutoTier(agent, { aborted: false });

  // 决策层仍然认为该剪（压力确实超了），但执行层必须停手。
  assert.equal(decision.tier, TIER.PRUNE);
  assert.equal(decision.pruned, 0);
  // 一条事件都不许写：写一条就损坏。
  assert.equal(session.appended.length, 0);
  // 也不许回退到官方全量修剪 —— 它同样 append surface 替换。
  assert.equal(env.calls.prune, 0);
});

test('driver：手动修剪（pruneAll）在 turn 已关闭时同样停手并标记原因', () => {
  const { env, agent, session } = makePrunableEnvironment({ turnOpen: false });

  const outcome = env.driver.pruneAll(agent);

  assert.equal(outcome.available, true);
  assert.equal(outcome.pruned, 0);
  assert.equal(outcome.skippedOutsideTurn, true);
  assert.equal(session.appended.length, 0);
  assert.equal(env.calls.prune, 0);
});

test('driver：turn 开放时正常修剪（守卫不误伤）', async () => {
  const { env, agent, session } = makePrunableEnvironment({ turnOpen: true });

  const decision = await env.driver.runAutoTier(agent, { aborted: false });

  assert.equal(decision.tier, TIER.PRUNE);
  assert.equal(decision.pruned, 1);
  const replaced = session.appended.filter((event) => event.surfaceOp !== undefined);
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].surfaceOp.startSeq, 1);
  // 影子价格事件照旧先写。
  const shadowPrices = session.appended.filter((event) => event.type === 'compaction/prune');
  assert.equal(shadowPrices.length, 1);
});

test('driver：agents 服务缺失时保持旧行为（无法判断就不阻断修剪）', async () => {
  // 不注入 agents：serviceOf 返回 undefined → isTurnOpen 回退 true。
  const env = makeDriverEnvironment({ auto: true, totalTokens: 650_000 });
  const agent = makeAgent();
  const session = makePrunableSession([{ seq: 1, text: 'a'.repeat(20_000) }]);
  agent.session = session;
  env.pruner.pruneContent = (blocks) => [{ type: 'text', text: blocks[0].text.slice(0, 100) }];
  env.meter.estimateMessage = (message) => message.content[0].text.length;

  const decision = await env.driver.runAutoTier(agent, { aborted: false });

  assert.equal(decision.pruned, 1);
  assert.equal(session.appended.filter((event) => event.surfaceOp !== undefined).length, 1);
});

// ---------------------------------------------------------------------------
// 触发层：code + 文案双判据（真实日志里同一类超限有两种 code）
// ---------------------------------------------------------------------------

/**
 * 造一个「可摘要」的 agent：带 routed provider/model、窗口与输出预留。
 *
 * @param {{ window?: number, maxTokens?: number }} [options] - 窗口参数。
 * @returns {any} agent。
 */
function makeSummarizableAgent({ window = 20_000, maxTokens = 0 } = {}) {
  return {
    options: { provider: 'test', model: 'test-model' },
    session: {
      id: 's-summarizable',
      requestContext: () => ({ contextWindow: window }),
      requestHeader: () => ({ config: { provider: 'test', model: 'test-model', maxTokens } }),
      surface: { replaceGeneration: 1 }
    },
    ctx: { get: () => undefined }
  };
}

/**
 * 造一个会流式返回段摘要的 llm 服务。
 *
 * @param {string[]} [record] - 记录每次调用 options 的数组。
 * @returns {any} llm 服务。
 */
function makeStreamingLlm(record = []) {
  return {
    async *stream(options) {
      record.push(options);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'segment summary text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'segment summary text' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  };
}

/** 造一个官方 SummaryResult 形状的返回值。 */
function makeSummaryResult() {
  return {
    summary: [{ type: 'text', text: 'final summary' }],
    rawOutput: [{ type: 'text', text: 'final summary' }],
    llmStreamCall: true,
    provider: 'test',
    model: 'test-model',
    maxTokens: 1024
  };
}

test('driver：request-finish 用 prepend 注册，不再注册已移除的 request-error / llm-retry 观察者', () => {
  const env = makeDriverEnvironment({ auto: false });
  env.driver.attach();
  const entry = env.ctx.collected.events.find((event) => event.name === 'agent/request-finish');
  assert.ok(entry !== undefined);
  assert.deepEqual(entry.options, { prepend: true });
  assert.equal(env.ctx.collected.events.some((event) => event.name === 'agent/request-error'), false);
  assert.equal(env.ctx.collected.events.some((event) => event.name === 'session/event'), false);
});

test('driver：INVALID_REQUEST + 超限文案由 request-finish 兜底（真实日志 11-23 的措辞）', async () => {
  const env = makeDriverEnvironment({ auto: false });
  const agent = makeAgent({ generation: 1 });
  env.engine.compactIfNeeded = async (target, trigger, signal) => {
    env.calls.compactIfNeeded.push({ trigger, signal });
    agent.session.surface.replaceGeneration += 1;
    return { shadowedSeqs: [1], shadowedTokenCount: 10 };
  };
  const result = await env.driver.onRequestFinish(
    finishPayload(agent, {
      kind: 'error',
      failure: {
        code: 'INVALID_REQUEST',
        status: 400,
        message:
          '400 {"error":{"message":"Upstream request failed: [invalid_request_error] Input too long: model limit 1048576 tokens, requested 1052445 tokens trace_id: 76a0814c8b3d6ad06ef5927dbecd94cd","type":"invalid_request_error"},"type":"error"}'
      }
    }),
    async () => undefined
  );
  assert.deepEqual(result, { kind: 'retry' });
  assert.equal(env.calls.compactIfNeeded.length, 1);
});

test('driver：普通 INVALID_REQUEST（非超限文案）不触发兜底', async () => {
  const env = makeDriverEnvironment({ auto: false });
  const agent = makeAgent();
  let nextCalled = 0;
  const result = await env.driver.onRequestFinish(
    finishPayload(agent, {
      kind: 'error',
      failure: { code: 'INVALID_REQUEST', status: 400, message: 'tools.0.input_schema is invalid' }
    }),
    async () => {
      nextCalled += 1;
      return undefined;
    }
  );
  assert.equal(nextCalled, 1);
  assert.equal(result, undefined);
  assert.equal(env.calls.compactIfNeeded.length, 0);
});

test('driver：tierOptions 读引擎已解析的 headroomTokens（显式覆盖生效）', () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 0 });
  const agent = makeAgent({ contextWindow: 128_000 });
  // 引擎未显式配置 headroom 时按 rc.1 官方默认 32,768：阈值被预算夹到 95,232。
  env.engine.config = { maxTokens: 65_536 };
  assert.equal(env.driver.decide(agent).compactThresholdTokens, 95_232);
  // 引擎显式 headroomTokens: 2048（如 e2e patch）时，阈值回到 0.8 × 128k = 102,400。
  env.engine.config = { maxTokens: 65_536, headroomTokens: 2_048 };
  assert.equal(env.driver.decide(agent).compactThresholdTokens, 102_400);
  assert.equal(env.driver.describe(agent).headroomTokens, 2_048);
});

// ---------------------------------------------------------------------------
// 分块摘要兜底：包住引擎 summarize，预算内单次、预算外/超限时 map-reduce
// ---------------------------------------------------------------------------

test('driver：ensureSummarizer 包装引擎 summarize，卸载时恢复', () => {
  const env = makeDriverEnvironment({ auto: false });
  const agent = makeSummarizableAgent();
  const original = async () => makeSummaryResult();
  env.engine.summarize = original;
  env.engine.config = { maxTokens: 1024 };

  const disposers = env.driver.attach();
  env.driver.ensureSummarizer(agent);

  assert.notEqual(env.engine.summarize, original);
  assert.equal(env.driver.diag().summarizerPatched, 1);

  for (const dispose of disposers) dispose();
  assert.equal(env.engine.summarize, original);
});

test('driver：预算内的摘要原样走官方单次（不触发分块）', async () => {
  const llmCalls = [];
  const env = makeDriverEnvironment({ auto: false, services: { llm: makeStreamingLlm(llmCalls) } });
  const agent = makeSummarizableAgent();
  let originalCalls = 0;
  let receivedInput;
  env.engine.summarize = async (input) => {
    originalCalls += 1;
    receivedInput = input;
    return makeSummaryResult();
  };
  env.engine.config = { maxTokens: 1024 };
  env.driver.ensureSummarizer(agent);

  const result = await env.engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(400) }] }] },
    agent
  );

  assert.equal(originalCalls, 1);
  assert.equal(llmCalls.length, 0);
  assert.equal(result.llmStreamCall, true);
  assert.equal(typeof receivedInput.inputTokens, 'number', 'rc.1 官方 summarizeWithLlm 需要 inputTokens 计算输出上限');
  assert.ok(Number.isFinite(receivedInput.inputTokens) && receivedInput.inputTokens > 0);
  assert.equal(env.driver.diag().chunkedFallbacks, 0);
});

test('driver：预估超预算时直接分块，段摘要走 llm.stream，总摘要走官方 summarizer', async () => {
  const llmCalls = [];
  const env = makeDriverEnvironment({ auto: false, services: { llm: makeStreamingLlm(llmCalls) } });
  const agent = makeSummarizableAgent();
  let originalCalls = 0;
  const synthesizeInputs = [];
  env.engine.summarize = async (input) => {
    originalCalls += 1;
    synthesizeInputs.push(input);
    return makeSummaryResult();
  };
  env.engine.config = { maxTokens: 1024 };
  env.driver.ensureSummarizer(agent);

  const result = await env.engine.summarize(
    {
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'S'.repeat(40) }] },
        ...Array.from({ length: 5 }, (_, index) => ({
          role: 'user',
          content: [{ type: 'text', text: `m${index}-` + 'x'.repeat(30_000) }]
        }))
      ]
    },
    agent
  );

  assert.ok(llmCalls.length >= 2, `expected several segment calls, got ${llmCalls.length}`);
  // 段请求不带工具、带 purpose=compaction。
  assert.equal(llmCalls[0].purpose, 'compaction');
  assert.equal('tools' in llmCalls[0], false);
  assert.match(llmCalls[0].messages[0].content[0].text, /condensing one segment/);
  // 只做一次总摘要，且输入是「system + 段摘要」，不再带原始正文。
  assert.equal(originalCalls, 1);
  assert.equal(synthesizeInputs[0].messages[0].role, 'system');
  assert.match(synthesizeInputs[0].messages[1].content[0].text, /consolidated summaries/);
  assert.equal(
    Number.isFinite(synthesizeInputs[0].inputTokens),
    true,
    'rc.1：精简后的总摘要输入必须带 inputTokens（缺失会让官方 fittedOutputCap 算出 NaN，compaction/summary 被 Session 拒绝）',
  );
  // 结果不再声称只由一次 llm.stream 产生。
  assert.equal('llmStreamCall' in result, false);
  assert.equal(env.driver.diag().chunkedFallbacks, 1);
});

test('driver：官方单次摘要自己抛超限时回退到分块', async () => {
  const llmCalls = [];
  const env = makeDriverEnvironment({ auto: false, services: { llm: makeStreamingLlm(llmCalls) } });
  const agent = makeSummarizableAgent();
  let originalCalls = 0;
  env.engine.summarize = async () => {
    originalCalls += 1;
    if (originalCalls === 1) {
      const error = new Error("400 ... this model's maximum context length is 1048576 tokens, but the prompt contains 1049641 input tokens");
      error.code = 'CONTEXT_WINDOW_EXCEEDED';
      throw error;
    }
    return makeSummaryResult();
  };
  env.engine.config = { maxTokens: 1024 };
  env.driver.ensureSummarizer(agent);

  // 估算在预算内（小输入），但官方单次仍然超限 → 必须分块兜底。
  const result = await env.engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'y'.repeat(400) }] }] },
    agent
  );

  assert.equal(originalCalls, 2, 'first attempt + final synthesis');
  assert.ok(llmCalls.length >= 1);
  assert.equal('llmStreamCall' in result, false);
  assert.equal(env.driver.diag().chunkedFallbacks, 1);
});

test('driver：非超限错误不会被分块掩盖（原样抛给引擎）', async () => {
  const llmCalls = [];
  const env = makeDriverEnvironment({ auto: false, services: { llm: makeStreamingLlm(llmCalls) } });
  const agent = makeSummarizableAgent();
  env.engine.summarize = async () => {
    const error = new Error('401 Unauthorized');
    error.code = 'AUTH';
    throw error;
  };
  env.engine.config = { maxTokens: 1024 };
  env.driver.ensureSummarizer(agent);

  await assert.rejects(
    () => env.engine.summarize({ messages: [{ role: 'user', content: [{ type: 'text', text: 'z'.repeat(400) }] }] }, agent),
    /401 Unauthorized/
  );
  assert.equal(llmCalls.length, 0);
  assert.equal(env.driver.diag().chunkedFallbacks, 0);
});

// ---------------------------------------------------------------------------
// 压力测量的安全网：估算 vs 提供方实测取大（真实事故的停摆根因）
// ---------------------------------------------------------------------------

test('driver：provider 实测压力高于估算时按实测决策（估算法失效不再导致停摆）', () => {
  // 真实事故：turn 426 起 provider usage 已 839,046（> 838,860 阈值），
  // 但 tokenMeter 的 usage 锚点失效后退回 chars/4 启发式，估算明显更低 → 一直不压。
  const env = makeDriverEnvironment({ auto: true, totalTokens: 500_000, providerPressure: 900_000 });
  const agent = makeAgent();
  const decision = env.driver.decide(agent);
  assert.equal(decision.tier, TIER.COMPACT);
  assert.equal(decision.pressedBy, 'provider');
  assert.equal(decision.measuredTokens, 500_000);
  assert.equal(decision.providerPressureTokens, 900_000);
});

test('driver：估算更高时仍以估算为准（不会被较小的 provider 值拉低）', () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 650_000, providerPressure: 600_000 });
  const agent = makeAgent();
  const decision = env.driver.decide(agent);
  assert.equal(decision.tier, TIER.PRUNE);
  assert.equal(decision.pressedBy, 'estimate');
  assert.equal(decision.providerPressureTokens, 600_000);
});

test('driver：没有 contextPressure 投影时退化为纯估算（旧行为不变）', () => {
  const env = makeDriverEnvironment({
    auto: true,
    totalTokens: 900_000,
    providerPressureEnabled: false
  });
  const agent = makeAgent();
  const decision = env.driver.decide(agent);
  assert.equal(decision.tier, TIER.COMPACT);
  assert.equal(decision.pressedBy, 'estimate');
  assert.equal(decision.providerPressureTokens, null);
});

test('driver：决策的诊断字段进入 statusFor（事后可查「为什么没压」）', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 500_000, providerPressure: 900_000 });
  const agent = makeAgent();
  await env.driver.onPreStep({ agent, signal: { aborted: false } }, async () => undefined);
  const status = env.driver.statusFor(agent);
  assert.equal(status.lastDecision.pressedBy, 'provider');
  assert.equal(status.lastDecision.providerPressureTokens, 900_000);
  assert.equal(status.lastDecision.baselineKind, 'usage');
});

test('driver：超过单次摘要上限时不再尝试官方单次（直接分块）', async () => {
  const llmCalls = [];
  const env = makeDriverEnvironment({ auto: false, services: { llm: makeStreamingLlm(llmCalls) } });
  const agent = makeSummarizableAgent({ window: 400_000 });
  let originalCalls = 0;
  env.engine.summarize = async () => {
    originalCalls += 1;
    return makeSummaryResult();
  };
  env.engine.config = { maxTokens: 1024 };
  env.driver.ensureSummarizer(agent);

  const messages = [];
  for (let index = 0; index < 6; index += 1) {
    messages.push({ role: 'user', content: [{ type: 'text', text: 'q'.repeat(200_000) }] });
  }
  const result = await env.engine.summarize({ messages }, agent);

  // 官方单次只被当作「总摘要」调用一次，没有先撞一次 300K tokens 的大请求。
  assert.equal(originalCalls, 1);
  assert.ok(llmCalls.length >= 2, `expected segment calls, got ${llmCalls.length}`);
  assert.equal('llmStreamCall' in result, false);
});

test('driver：官方单次抛 RangeError（栈溢出）时回退分块，并记住该会话', async () => {
  const llmCalls = [];
  const env = makeDriverEnvironment({ auto: false, services: { llm: makeStreamingLlm(llmCalls) } });
  const agent = makeSummarizableAgent({ window: 400_000 });
  let originalCalls = 0;
  let throwOnce = true;
  env.engine.summarize = async () => {
    originalCalls += 1;
    if (throwOnce) {
      throwOnce = false;
      throw new RangeError('Maximum call stack size exceeded');
    }
    return makeSummaryResult();
  };
  env.engine.config = { maxTokens: 1024 };
  env.driver.ensureSummarizer(agent);

  const small = { messages: [{ role: 'user', content: [{ type: 'text', text: 'w'.repeat(400) }] }] };
  const first = await env.engine.summarize(small, agent);
  assert.equal(originalCalls, 2, 'failed single-shot + final synthesis');
  assert.ok(llmCalls.length >= 1);
  assert.equal('llmStreamCall' in first, false);

  // 第二次：会话已被记住 → 不再尝试单次，官方只做总摘要。
  const callsBefore = originalCalls;
  const llmBefore = llmCalls.length;
  const second = await env.engine.summarize(small, agent);
  assert.equal(originalCalls, callsBefore + 1, 'only the final synthesis call');
  assert.ok(llmCalls.length > llmBefore);
  assert.equal('llmStreamCall' in second, false);
});

test('driver：引擎压力路径空转但提供方压力越线时，强制走 context-overflow 压缩', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 500_000, providerPressure: 900_000 });
  const agent = makeAgent();
  const triggers = [];
  env.engine.compactIfNeeded = async (_agent, trigger) => {
    triggers.push(trigger);
    if (trigger === 'pressure') return null; // 官方引擎自己低估 → 空转
    return { shadowedSeqs: [1, 2], shadowedTokenCount: 900_000 };
  };

  const outcome = await env.driver.runAutoTier(agent, { aborted: false });

  assert.deepEqual(triggers, ['pressure', 'context-overflow']);
  assert.equal(outcome.compacted, true);
  assert.equal(outcome.tier, TIER.COMPACT);
});

test('driver：引擎压力路径空转且没有提供方压力证据时不强制压缩', async () => {
  const env = makeDriverEnvironment({ auto: true, totalTokens: 900_000, providerPressureEnabled: false });
  const agent = makeAgent();
  const triggers = [];
  env.engine.compactIfNeeded = async (_agent, trigger) => {
    triggers.push(trigger);
    return null;
  };

  const outcome = await env.driver.runAutoTier(agent, { aborted: false });

  assert.deepEqual(triggers, ['pressure']);
  assert.equal(outcome.compacted, false);
});
