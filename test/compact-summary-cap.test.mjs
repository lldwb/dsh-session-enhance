/**
 * 1.42.0：压缩摘要的输出上限与可回退失败（cap-no-text / 栈溢出 / 单次截断）。
 *
 * ## 现场（session-9c876ab3，2026-12-09）
 *
 * L2 深度压缩连续 5 次失败，`compaction/end.error` 都是
 * `segment summary hit the token cap with no text`；每次 2–6 分钟，手动压缩跑满
 * 1800 秒超时，会话一直卡在 81–87% 窗口。根因：分段摘要**继承会话的
 * `reasoningEffort: "max"`**，而输出上限固定 8192 —— reasoning 把预算吃光、正文为空。
 *
 * 本文件钉住修复的四个部分：
 * 1. 段摘要 effort 默认 `low`（可配置，`inherit` 回旧行为）；
 * 2. 输出上限不足 → 自动降 effort + 放大预算重试一次；
 * 3. 官方单次摘要的 `MAX_TOKENS`（截断）→ 回退分块摘要，而不是整次失败；
 * 4. 压缩日志与 diag 能回答「哪一段、多久、用什么 effort/maxTokens、为什么失败」。
 *
 * @module dsh-session-enhance/test/compact-summary-cap
 */

import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createCompactionDriver } from '../lib/compact/host.mjs';
import {
  DEFAULT_MAP_MAX_TOKENS,
  DEFAULT_MAP_MAX_TOKENS_CAP,
  chunkedSummarize,
  resolveChunkBudget,
} from '../lib/compact/summarizer.mjs';

// ---------------------------------------------------------------------------
// 纯决策：预算里的输出上限
// ---------------------------------------------------------------------------

test('1.42.0：resolveChunkBudget 返回段摘要输出上限与重试天花板', () => {
  const budget = resolveChunkBudget({ contextWindow: 1_000_000, summaryMaxTokens: 65_536, toolsTokens: 6_000 });
  assert.ok(budget);
  assert.equal(budget.mapMaxTokens, DEFAULT_MAP_MAX_TOKENS);
  assert.equal(budget.mapMaxTokensCap, DEFAULT_MAP_MAX_TOKENS_CAP);
  assert.ok(budget.mapMaxTokensCap >= budget.mapMaxTokens);
});

test('1.42.0：resolveChunkBudget 允许调用方覆盖段摘要输出上限（并保证 cap ≥ 初始值）', () => {
  const budget = resolveChunkBudget({
    contextWindow: 1_000_000,
    summaryMaxTokens: 65_536,
    toolsTokens: 0,
    mapMaxTokens: 16_384,
  });
  assert.equal(budget?.mapMaxTokens, 16_384);
  assert.ok(budget.mapMaxTokensCap >= 16_384);
  const tiny = resolveChunkBudget({ contextWindow: 300_000, summaryMaxTokens: 0, toolsTokens: 0, mapMaxTokens: 64 });
  assert.equal(tiny?.mapMaxTokens, 1_024, '低于下限时收敛到 1024');
});

// ---------------------------------------------------------------------------
// 纯函数：分块摘要的可回退失败
// ---------------------------------------------------------------------------

/** 构造一条最小输入。 */
function smallInput(text = 'hello world') {
  return { messages: [{ role: 'user', content: [{ type: 'text', text }] }] };
}

test('1.42.0：分块摘要把栈溢出当可回退——段内二分后成功（不再整次判死）', async () => {
  const budget = {
    available: 200_000,
    segmentTokens: 4_000,
    mapMaxTokens: 8_192,
    maxSegments: 8,
    maxMapCalls: 32,
    maxSplitDepth: 2,
    singleShotMaxTokens: 250_000,
  };
  let calls = 0;
  const result = await chunkedSummarize({
    input: smallInput('x'.repeat(40_000)),
    budget,
    deps: {
      log: () => {},
      isOverflow: () => false,
      isRecoverable: (error) => error instanceof RangeError,
      mapSegment: async (prompt) => {
        calls += 1;
        // 第一次（整段）抛栈溢出；二分后的更小段正常。
        if (calls === 1) throw new RangeError('Maximum call stack size exceeded');
        assert.ok(prompt.length < 40_000, '二分后请求应更小');
        return { text: '段摘要' };
      },
      synthesize: async () => ({ summary: [{ type: 'text', text: '总摘要' }] }),
    },
  });
  assert.ok(calls >= 2, '应当二分后重试');
  assert.ok(result !== undefined);
});

test('1.42.0：总摘要的可回退失败也会降级重试（先去 system、再截断正文）', async () => {
  const budget = {
    available: 200_000,
    segmentTokens: 4_000,
    mapMaxTokens: 8_192,
    maxSegments: 4,
    maxMapCalls: 16,
    maxSplitDepth: 2,
    singleShotMaxTokens: 250_000,
  };
  const synthCalls = [];
  const result = await chunkedSummarize({
    input: {
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'system header' }] },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
    },
    budget,
    deps: {
      log: () => {},
      isOverflow: () => false,
      isRecoverable: () => true,
      mapSegment: async () => ({ text: '段摘要' }),
      synthesize: async ({ messages }) => {
        synthCalls.push(messages.map((m) => m.role).join(','));
        if (synthCalls.length === 1) throw new Error('segment summary hit the token cap with no text');
        return { summary: [{ type: 'text', text: '总摘要' }] };
      },
    },
  });
  assert.equal(synthCalls.length, 2, '第一次失败后应重试一次');
  assert.equal(synthCalls[0], 'system,user');
  assert.equal(synthCalls[1], 'user', '重试时去掉 system 头');
  assert.ok(result !== undefined);
});

// ---------------------------------------------------------------------------
// 驱动器级：单次截断 → 分块；段输出上限 → 降 effort/放大预算重试
// ---------------------------------------------------------------------------

/** 造一个 mock 插件上下文。 */
function makeCtx(services = {}) {
  const cleanups = [];
  return {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      const dispose = factory();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
    logger: { info() {}, warn() {}, debug() {} },
    collected: { cleanups },
  };
}

/** 造一个 agent。 */
function makeAgent(options = {}) {
  return {
    session: {
      id: options.sessionId ?? 'session-cap-test',
      requestContext: () => ({ contextWindow: options.contextWindow ?? 1_000_000 }),
      requestHeader: () => ({
        config: {
          maxTokens: options.maxTokens ?? 0,
          provider: 'sub2api',
          model: 'deepseek-flash',
          reasoningEffort: options.sessionEffort ?? 'max',
        },
        tools: [],
      }),
      surface: { replaceGeneration: 1 },
      append: () => ({ seq: 1 }),
      toolHistory: () => [],
    },
    ctx: { get: (name) => (options.agentServices ?? {})[name] },
    options: { provider: 'sub2api', model: 'deepseek-flash' },
  };
}

/**
 * 造一个 mock llm：按 `script` 逐次返回 chunk。
 *
 * `script` 的每一项是 `(options) => chunk[]`。
 */
function makeLlm(script) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push({ ...options, messages: undefined });
      const step = script[calls.length - 1] ?? script[script.length - 1];
      async function* run() {
        for (const chunk of step(options, calls.length)) yield chunk;
      }
      return run();
    },
  };
}

/** 造一个 compaction 引擎桩：`summarize` 由 `summarize` 决定。 */
function makeEngine(summarize) {
  const calls = { summarize: 0, compactIfNeeded: [] };
  return {
    config: { maxTokens: 65_536 },
    calls,
    summarize: async (...args) => {
      calls.summarize += 1;
      return summarize(args[0], args[1], args[2], calls.summarize);
    },
    compactIfNeeded: async (agent, trigger) => {
      calls.compactIfNeeded.push(trigger);
      return { shadowedSeqs: [1], shadowedTokenCount: 100 };
    },
  };
}

/** 造一个可用的 driver 环境（只包含压缩所需最小服务）。 */
function makeDriverEnvironment(options = {}) {
  const engine = options.engine ?? makeEngine(async () => ({ summary: [{ type: 'text', text: 'ok' }] }));
  const llm = options.llm ?? makeLlm([() => [{ type: 'text-delta', text: 'seg' }, { type: 'finish', reason: { kind: 'end-turn' } }]]);
  const pruner = { pruneSession: () => ({ pruned: [], charsRemoved: 0 }) };
  let totalTokens = options.totalTokens ?? 0;
  const meter = {
    measure: () => ({ totalTokens, baseline: { kind: 'usage' } }),
    estimateMessage: () => 10,
    contextPressure: () => ({ pressureTokens: totalTokens }),
  };
  const agents = { get: (id) => (id === env.agent?.session?.id ? env.agent : undefined), turnBoundaryOf: () => ({ turn: 3 }) };
  const services = {
    compaction: engine,
    toolResultPruner: pruner,
    tokenMeter: meter,
    agents,
    llm,
    ...(options.services ?? {}),
  };
  const ctx = makeCtx(services);
  const env = {
    ctx,
    engine,
    llm,
    meter,
    driver: createCompactionDriver({
      ctx,
      readAutoCompact: () => options.auto !== false,
      readTierRatios: () => ({ pruneRatio: 0.6, compactRatio: 0.8 }),
      readSummaryEffort: options.readSummaryEffort,
      logger: ctx.logger,
      journalPath: options.journalPath,
    }),
    agent: undefined,
    setTotalTokens: (value) => { totalTokens = value; },
  };
  env.agent = makeAgent({ agentServices: options.agentServices ?? {} });
  return env;
}

/** 读 journal 文件为对象数组。 */
function readJournal(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

test('1.42.0：单次摘要 MAX_TOKENS → 回退分块；段输出上限空正文 → 降 effort/放大预算重试', async () => {
  const journalPath = join(tmpdir(), `dsh-session-enhance-cap-${process.pid}-${Date.now()}.jsonl`);
  const engine = makeEngine(async (_input, _agent, _signal, call) => {
    if (call === 1) {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)');
      error.code = 'MAX_TOKENS';
      throw error;
    }
    return { summary: [{ type: 'text', text: 'final summary' }], provider: 'sub2api', model: 'deepseek-flash', llmStreamCall: true };
  });
  const llm = makeLlm([
    // 第 1 次（effort=low, maxTokens=8192）：reasoning 吃满、正文为空。
    () => [{ type: 'finish', reason: { kind: 'max-tokens' } }],
    // 第 2 次（重试，maxTokens=16384）：正常产出。
    () => [{ type: 'text-delta', text: 'segment summary text' }, { type: 'finish', reason: { kind: 'end-turn' } }],
  ]);
  const env = makeDriverEnvironment({ engine, llm, journalPath });
  env.driver.patchEngine(engine);
  try {
    const result = await engine.summarize(smallInput('hello'), env.agent);
    assert.ok(result !== undefined);
    // 单次失败 1 次 + 分块总摘要 1 次。
    assert.equal(engine.calls.summarize, 2, '单次截断后必须回退分块并重新合成');
    // 段摘要两次尝试：默认 low / 8192 → low / 16384。
    assert.equal(llm.calls.length, 2, '段摘要应重试一次');
    assert.equal(llm.calls[0].reasoningEffort, 'low', '1.42.0：默认不再继承会话 max');
    assert.equal(llm.calls[0].maxTokens, DEFAULT_MAP_MAX_TOKENS);
    assert.equal(llm.calls[1].reasoningEffort, 'low');
    assert.ok(llm.calls[1].maxTokens > llm.calls[0].maxTokens, '重试必须放大输出上限');
    assert.equal(llm.calls[0].purpose, 'compaction');
    assert.equal(llm.calls[0].sessionId, env.agent.session.id);
    // journal：每个阶段都能回答「卡在哪一步」。
    const rows = readJournal(journalPath);
    const kinds = rows.map((row) => row.kind);
    assert.ok(kinds.includes('single-shot-recoverable'), '应记录单次摘要截断回退');
    assert.ok(kinds.includes('chunked-start'));
    assert.ok(kinds.includes('chunked-done'));
    const segStart = rows.filter((row) => row.kind === 'segment-start');
    assert.equal(segStart.length, 2);
    assert.equal(segStart[0].attempt, 1);
    assert.equal(segStart[0].maxTokens, DEFAULT_MAP_MAX_TOKENS);
    assert.equal(segStart[0].effort, 'low');
    assert.equal(segStart[0].sessionId, env.agent.session.id, '段日志必须带 sessionId');
    assert.equal(segStart[1].attempt, 2);
    assert.ok(segStart[1].maxTokens > segStart[0].maxTokens);
    assert.equal(rows.filter((row) => row.kind === 'segment-failed').length, 1);
    assert.equal(rows.filter((row) => row.kind === 'segment-done').length, 1);
    // 诊断计数。
    const diag = env.driver.diag();
    assert.equal(diag.singleShotRecoveries, 1);
    assert.equal(diag.chunkedRuns, 1);
    assert.equal(diag.chunkedSegmentCalls, 2);
    assert.equal(diag.chunkedFailures, 0);
    assert.equal(diag.summaryReasoningEffort, 'low');
  } finally {
    try { rmSync(journalPath, { force: true }); } catch {}
  }
});

test('1.42.0：readSummaryEffort 生效（配置 inherit 时跟随会话 max）', async () => {
  const engine = makeEngine(async (_input, _agent, _signal, call) => {
    if (call === 1) {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)');
      error.code = 'MAX_TOKENS';
      throw error;
    }
    return { summary: [{ type: 'text', text: 'final' }] };
  });
  const llm = makeLlm([() => [{ type: 'text-delta', text: 'seg' }, { type: 'finish', reason: { kind: 'end-turn' } }]]);
  const env = makeDriverEnvironment({ engine, llm, readSummaryEffort: () => 'inherit' });
  env.driver.patchEngine(engine);
  await engine.summarize(smallInput('hello'), env.agent);
  assert.equal(llm.calls[0].reasoningEffort, 'max', 'inherit 应跟随会话 effort（旧行为）');
  assert.equal(env.driver.describe().summaryReasoningEffort, 'inherit');
});

test('1.42.0：配置 minimal/off 时 describe/diag 显示归一化后的 low（与真实执行一致）', () => {
  const env = makeDriverEnvironment({ readSummaryEffort: () => 'minimal' });
  assert.equal(env.driver.describe().summaryReasoningEffort, 'low');
  assert.equal(env.driver.diag().summaryReasoningEffort, 'low');
  const env2 = makeDriverEnvironment({ readSummaryEffort: () => 'off' });
  assert.equal(env2.driver.describe().summaryReasoningEffort, 'low');
  const env3 = makeDriverEnvironment({ readSummaryEffort: () => 'bogus' });
  assert.equal(env3.driver.describe().summaryReasoningEffort, 'low');
  // inherit 保留原样（由调用方在真正调用时解析成会话档位）。
  const env4 = makeDriverEnvironment({ readSummaryEffort: () => 'inherit' });
  assert.equal(env4.driver.describe().summaryReasoningEffort, 'inherit');
});

test('1.42.0：L2 失败写 journal 时带 sessionId，并在 diag 暴露最近失败原文', async () => {
  const journalPath = join(tmpdir(), `dsh-session-enhance-l2-${process.pid}-${Date.now()}.jsonl`);
  const engine = makeEngine(async () => ({ summary: [{ type: 'text', text: 'ok' }] }));
  engine.compactIfNeeded = async () => {
    const error = new Error('segment summary hit the token cap with no text');
    error.code = 'MAX_TOKENS';
    throw error;
  };
  const env = makeDriverEnvironment({ engine, journalPath, totalTokens: 850_000 });
  try {
    // 0.85 高于 compactRatio 0.8，但低于 DEFER_COMPACT_RATIO 0.9——pre-step 会推迟，
    // 所以直接用 turn-stopping 阶段触发「当场压缩」。
    await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
    const diag = env.driver.diag();
    assert.equal(diag.l2Attempts, 1);
    assert.equal(diag.l2Failures, 1);
    assert.equal(diag.lastFailure?.sessionId, env.agent.session.id, 'diag 必须能回答是哪个会话失败');
    assert.equal(diag.lastFailure?.maxTokens, true);
    assert.match(diag.lastFailure?.message ?? '', /token cap with no text/);
    const rows = readJournal(journalPath);
    const l2Start = rows.find((row) => row.kind === 'l2-start');
    const l2Failed = rows.find((row) => row.kind === 'l2-failed');
    assert.equal(l2Start?.sessionId, env.agent.session.id);
    assert.equal(l2Failed?.sessionId, env.agent.session.id);
    assert.equal(l2Failed?.maxTokens, true);
    assert.equal(l2Start?.summaryEffort, 'low');
  } finally {
    try { rmSync(journalPath, { force: true }); } catch {}
  }
});

test('1.42.0：L2 成功会计数并记录 lastSuccessAt', async () => {
  const engine = makeEngine(async () => ({ summary: [{ type: 'text', text: 'ok' }] }));
  const env = makeDriverEnvironment({ engine, totalTokens: 850_000 });
  await env.driver.runAutoTier(env.agent, undefined, 'turn-stopping');
  const diag = env.driver.diag();
  assert.equal(diag.l2Attempts, 1);
  assert.equal(diag.l2Successes, 1);
  assert.equal(diag.l2Failures, 0);
  assert.equal(typeof diag.lastSuccessAt, 'number');
});

// ---------------------------------------------------------------------------
// 1.42.0：确定性失败冷却（不再每回合重试一次）
// ---------------------------------------------------------------------------

/** 造一个「确定性失败」的引擎（输出上限空正文），并记录调用次数。 */
function deterministicFailureEngine() {
  const engine = makeEngine(async () => ({ summary: [{ type: 'text', text: 'ok' }] }));
  const calls = { count: 0 };
  engine.compactIfNeeded = async () => {
    calls.count += 1;
    const error = new Error('segment summary hit the token cap with no text');
    error.code = 'MAX_TOKENS';
    throw error;
  };
  engine.calls = Object.assign(engine.calls, { compactIfNeeded: [], engineFailureCalls: calls });
  return engine;
}

test('1.42.0：确定性失败进入冷却——空闲不重置，冷却期内不再自动重试', async () => {
  const engine = deterministicFailureEngine();
  const calls = engine.calls.engineFailureCalls;
  const env = makeDriverEnvironment({ engine, totalTokens: 850_000 });
  await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
  assert.equal(calls.count, 1);
  const afterFail = env.driver.statusFor(env.agent);
  assert.equal(afterFail.lastFailureKind, 'deterministic');
  assert.equal(typeof afterFail.cooldownUntil, 'number');
  assert.ok(afterFail.cooldownRemainingMs > 0);
  assert.equal(afterFail.autoFailures, 1);

  // agent 空闲（回合结束）不能清掉确定性失败的冷却。
  env.driver.onStatus({ status: 'idle', agent: env.agent });
  const afterIdle = env.driver.statusFor(env.agent);
  assert.equal(afterIdle.cooldownUntil, afterFail.cooldownUntil, '空闲不得清冷却');
  assert.equal(afterIdle.autoFailures, 1, '空闲不得清失败计数');

  // 下一轮再触发：直接返回 COOLDOWN，不再调用引擎、不再烧模型时间。
  const decision = await env.driver.runAutoTier(env.agent, undefined, 'pre-step');
  assert.equal(decision.reason, 'COOLDOWN');
  assert.equal(typeof decision.cooldownRemainingMs, 'number');
  assert.equal(calls.count, 1, '冷却期内不得再调用压缩引擎');
  // 1.42.0 审查修复：闸门的早退原因必须写回 lastDecision（否则面板看不到 COOLDOWN）。
  assert.equal(env.driver.statusFor(env.agent).lastDecision?.reason, 'COOLDOWN');
  assert.equal(env.driver.statusFor(env.agent).lastDecision?.tier, 'compact');

  // 手动压缩成功会调用 resetAutoFailures：冷却随之清除，下一次能真正再试。
  env.driver.resetAutoFailures(env.agent);
  assert.equal(env.driver.statusFor(env.agent).cooldownUntil, null);
  assert.equal(env.driver.statusFor(env.agent).lastFailureKind, null);
  const beforeManual = calls.count;
  await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
  assert.equal(calls.count, beforeManual + 1, '手动/成功重置后应重新尝试');
});

test('1.42.0：冷却到期后重新允许尝试（失败计数清零）', async () => {
  const engine = deterministicFailureEngine();
  const calls = engine.calls.engineFailureCalls;
  const env = makeDriverEnvironment({ engine, totalTokens: 850_000 });
  await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
  const state = env.driver.statusFor(env.agent);
  assert.equal(calls.count, 1);
  assert.equal(typeof state.cooldownUntil, 'number');
  // 把时钟推到冷却之后，再跑一次：应真正调用引擎。
  const realNow = Date.now;
  Date.now = () => /** @type {number} */ (state.cooldownUntil) + 1;
  try {
    await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
    assert.equal(calls.count, 2, '冷却结束后应重新尝试');
  } finally {
    Date.now = realNow;
  }
});

test('1.42.0：暂时性失败（503）仍按回合重置——下一轮值得再试', async () => {
  const engine = makeEngine(async () => ({ summary: [{ type: 'text', text: 'ok' }] }));
  const calls = { count: 0 };
  engine.compactIfNeeded = async () => {
    calls.count += 1;
    throw new Error('503 {"error":{"message":"Service temporarily unavailable"}}');
  };
  const env = makeDriverEnvironment({ engine, totalTokens: 850_000 });
  await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
  const afterFail = env.driver.statusFor(env.agent);
  assert.equal(afterFail.lastFailureKind, 'transient');
  assert.equal(afterFail.cooldownUntil, null, '暂时性失败不设冷却');
  // 空闲会重置熔断与失败计数（下一轮重新尝试）。
  env.driver.onStatus({ status: 'idle', agent: env.agent });
  const afterIdle = env.driver.statusFor(env.agent);
  assert.equal(afterIdle.autoFailures, 0);
  assert.equal(afterIdle.breakerOpen, false);
  const before = calls.count;
  await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
  assert.ok(calls.count > before, '暂时性失败下一轮应再试');
});


test('1.42.0：L2 失败日志记录失败类别与冷却时长', async () => {
  const journalPath = join(tmpdir(), `dsh-session-enhance-cooldown-${process.pid}-${Date.now()}.jsonl`);
  const engine = deterministicFailureEngine();
  const env = makeDriverEnvironment({ engine, journalPath, totalTokens: 850_000 });
  try {
    await assert.rejects(() => env.driver.runAutoTier(env.agent, undefined, 'turn-stopping'));
    const row = readJournal(journalPath).find((entry) => entry.kind === 'l2-failed');
    assert.equal(row?.failureKind, 'deterministic');
    assert.equal(row?.cooldownMs, 15 * 60_000);
    assert.equal(row?.maxTokens, true);
    // diag 也暴露冷却常量，便于面板/排障对齐。
    assert.equal(env.driver.diag().deterministicCooldownMs, 15 * 60_000);
  } finally {
    try { rmSync(journalPath, { force: true }); } catch {}
  }
});

