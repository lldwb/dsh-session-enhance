/**
 * 1.43.0：对齐 Claude Code 的三处压缩设计。
 *
 * 1. **摘要输出预留**（`reservedTokensForSummary`）：压力预算里扣掉「摘要自身输出」，
 *    保证摘要请求自己也装得下，而不是等它超窗后靠分块救。
 * 2. **单次摘要优先**：单次输入上限从固定 250K 改为 `max(250K, 窗口 × 0.5)`，
 *    大会话优先走官方单次（复用前缀缓存、少一个分块单点失败面）；
 *    单次超时也按可回退处理（退到更小的分块请求）。
 * 3. **失败分类补齐 stop_reason 口径**：`max_tokens`（输出上限截断）单独分类并给建议。
 *
 * @module dsh-session-enhance/test/compact-single-shot
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCompactionDriver } from '../lib/compact/host.mjs';
import { isTimeoutFailure } from '../lib/compact/overflow.mjs';
import {
  DEFAULT_SINGLE_SHOT_MAX_TOKENS,
  DEFAULT_SINGLE_SHOT_WINDOW_RATIO,
  decideSummaryPath,
  resolveChunkBudget,
} from '../lib/compact/summarizer.mjs';
import {
  DEFAULT_SUMMARY_RESERVE_TOKENS,
  SUMMARY_RESERVE_WINDOW_RATIO,
  pressureBudget,
  resolveTier,
  summaryReserveFor,
} from '../lib/compact/tiers.mjs';

// ---------------------------------------------------------------------------
// A. 摘要输出预留
// ---------------------------------------------------------------------------

test('1.43.0：摘要预留按窗口比例收敛（1M 取满 16K，128K 取 5% = 6.4K）', () => {
  assert.equal(DEFAULT_SUMMARY_RESERVE_TOKENS, 16_384);
  assert.equal(SUMMARY_RESERVE_WINDOW_RATIO, 0.05);
  assert.equal(summaryReserveFor({ contextWindow: 1_000_000 }), 16_384);
  assert.equal(summaryReserveFor({ contextWindow: 128_000 }), 6_400);
  assert.equal(summaryReserveFor({ contextWindow: 50_000 }), 2_500);
  // 非法/缺失回落到默认值（无窗口时不做比例收敛）。
  assert.equal(summaryReserveFor({}), 16_384);
  assert.equal(summaryReserveFor({ contextWindow: 0 }), 16_384);
  assert.equal(summaryReserveFor({ contextWindow: 1_000_000, summaryReserveTokens: 8_192 }), 8_192);
});

test('0.4.0-rc.1：压力预算 = 窗口 − headroom（不再扣输出预留/摘要预留）', () => {
  // 1M：1,000,000 − 32,768 = 967,232
  assert.equal(pressureBudget({ contextWindow: 1_000_000, maxTokens: 0 }), 967_232);
  // 128K + 8K 输出预留：128,000 − 32,768 = 95,232（rc.1 不再扣 8K 输出预留）
  assert.equal(pressureBudget({ contextWindow: 128_000, maxTokens: 8_000 }), 95_232);
  // 显式覆盖 headroomTokens 时按覆盖值算
  assert.equal(pressureBudget({ contextWindow: 128_000, headroomTokens: 2_048 }), 125_952);
});

test('0.4.0-rc.1：resolveTier 阈值按 rc.1 公式，1M 窗口下由插件自有 0.8 比例约束', () => {
  const big = resolveTier({ contextWindow: 1_000_000, maxTokens: 0, totalTokens: 0 });
  assert.equal(big.compactThresholdTokens, 800_000);
  assert.equal(big.pruneThresholdTokens, 600_000);
  const small = resolveTier({ contextWindow: 128_000, maxTokens: 8_000, totalTokens: 0 });
  assert.equal(small.compactThresholdTokens, 95_232, '0.8×128k=102,400 被 128k−32,768 夹住');
  assert.equal(small.pruneThresholdTokens, 76_800);
});

// ---------------------------------------------------------------------------
// B. 单次摘要优先 + 超时回退
// ---------------------------------------------------------------------------

test('1.43.0：单次摘要上限按窗口放大并夹取可用预算（1M → 800K；200K → 夹到可用预算）', () => {
  assert.equal(DEFAULT_SINGLE_SHOT_WINDOW_RATIO, 0.8);
  const big = resolveChunkBudget({ contextWindow: 1_000_000, summaryMaxTokens: 65_536, toolsTokens: 6_000 });
  // max(250K, 1M×0.8=800K)=800K，再与 available(926,416) 取小 → 800K
  assert.equal(big?.singleShotMaxTokens, 800_000);
  const mid = resolveChunkBudget({ contextWindow: 200_000, summaryMaxTokens: 20_000, toolsTokens: 0 });
  // max(250K, 200K×0.8=160K)=250K，再与 available(177,952) 取小 → 177,952
  assert.equal(mid?.singleShotMaxTokens, 177_952);
  const tiny = resolveChunkBudget({ contextWindow: 10_000, summaryMaxTokens: 4_000, toolsTokens: 0 });
  // available = 10,000 − 4,000 − 0 − 2,048 = 3,952 < 2×MIN_SEGMENT(2,048) → 不可分块。
  assert.equal(tiny, undefined);
});

test('0.4.0-rc.1：上限放大后，1M 窗口的常规压力被压范围仍走单次', () => {
  const budget = resolveChunkBudget({ contextWindow: 1_000_000, summaryMaxTokens: 65_536, toolsTokens: 6_000 });
  // rc.1 官方默认阈值 0.9 且 retainTail 默认 false；插件 auto 模式在 0.8 触发。
  // 常规被压范围（约 640K–800K）乘保守系数落在 800K 单次上限内。
  const decision = decideSummaryPath({
    estimated: 800_000,
    available: budget?.available,
    singleShotMaxTokens: budget?.singleShotMaxTokens,
  });
  assert.equal(decision.singleShot, true, decision.reason);
  // 超过上限（例如 850K）才分块。
  const over = decideSummaryPath({
    estimated: 850_000,
    available: budget?.available,
    singleShotMaxTokens: budget?.singleShotMaxTokens,
  });
  assert.equal(over.singleShot, false, over.reason);
});

test('1.43.0：isTimeoutFailure 识别超时（code TIMEOUT / timeout 文案），不误判其它错误', () => {
  assert.equal(isTimeoutFailure({ code: 'TIMEOUT', message: 'whatever' }), true);
  assert.equal(isTimeoutFailure(new Error('pi-ai stream idle timeout after 300000ms')), true);
  assert.equal(isTimeoutFailure(new Error('Request timed out.')), true);
  assert.equal(isTimeoutFailure(new Error("maximum context length is 1048576 tokens")), false);
  assert.equal(isTimeoutFailure(new Error('segment summary hit the token cap with no text')), false);
  assert.equal(isTimeoutFailure(undefined), false);
});

// ---------------------------------------------------------------------------
// C. 失败分类（stop_reason 口径）
// ---------------------------------------------------------------------------

/** 造一个最小 driver（只测 lastCompactionError 的分类）。 */
function makeDriverWithLog(compactionEndError) {
  const events = [{
    type: 'compaction/end',
    seq: 10,
    time: 1_790_000_000_000,
    data: { error: compactionEndError },
  }];
  const services = {
    sessionQuery: { readSession: async () => ({ events }) },
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };
  return {
    driver: createCompactionDriver({ ctx, readAutoCompact: () => true, logger: ctx.logger }),
    agent: { session: { id: 'session-x' } },
  };
}

test('1.43.0：最近一次压缩失败被分类为 OUTPUT_CAP，并给出「调大 maxTokens / 降 effort」建议', async () => {
  const { driver, agent } = makeDriverWithLog('segment summary hit the token cap with no text');
  const diagnosis = await driver.lastCompactionError(agent);
  assert.equal(diagnosis?.kind, 'OUTPUT_CAP');
  assert.match(diagnosis?.advice ?? '', /maxTokens/);
  assert.match(diagnosis?.advice ?? '', /summaryReasoningEffort/);
});

test('1.43.0：官方单次摘要的截断错误同样归类为 OUTPUT_CAP', async () => {
  const { driver, agent } = makeDriverWithLog('summarization truncated at the token cap (incomplete checkpoint)');
  const diagnosis = await driver.lastCompactionError(agent);
  assert.equal(diagnosis?.kind, 'OUTPUT_CAP');
});

test('1.43.0：原有分类不受影响（限流 / 超窗 / 中止 / 其它）', async () => {
  const transient = await makeDriverWithLog('503 {"error":{"message":"Service temporarily unavailable"}}').driver.lastCompactionError({ session: { id: 's' } });
  assert.equal(transient?.kind, 'UPSTREAM_TRANSIENT');
  const overflow = await makeDriverWithLog("maximum context length is 1048576 tokens, but the prompt contains 1049641 input tokens").driver.lastCompactionError({ session: { id: 's' } });
  assert.equal(overflow?.kind, 'OVERFLOW');
  const aborted = await makeDriverWithLog('This operation was aborted').driver.lastCompactionError({ session: { id: 's' } });
  assert.equal(aborted?.kind, 'ABORTED');
  const other = await makeDriverWithLog('model returned a completed response with no content').driver.lastCompactionError({ session: { id: 's' } });
  assert.equal(other?.kind, 'SUMMARY_UNUSABLE');
});

// ---------------------------------------------------------------------------
// 接线级：单次摘要超时 → 退到分块，并记住该会话
// ---------------------------------------------------------------------------

/** 造一个最小 driver 环境（单次摘要超时 → 分块；llm 可中途替换）。 */
function makeTimeoutFallbackEnvironment() {
  const engineCalls = { summarize: 0 };
  const engine = {
    config: { maxTokens: 65_536 },
    compactIfNeeded: async () => ({ shadowedSeqs: [1], shadowedTokenCount: 10 }),
    summarize: async (input, agent, signal, attemptNumber) => {
      engineCalls.summarize += 1;
      // 第 1 次（官方单次摘要）超时；之后（分块总摘要）成功。
      if (engineCalls.summarize === 1) throw new Error('pi-ai stream idle timeout after 300000ms');
      return { summary: [{ type: 'text', text: 'final summary' }], provider: 'p', model: 'm', llmStreamCall: true };
    },
  };
  const llmCalls = [];
  const successLlm = {
    stream(options) {
      llmCalls.push({ ...options, messages: undefined });
      async function* run() {
        yield { type: 'text-delta', text: 'segment summary' };
        yield { type: 'finish', reason: { kind: 'end-turn' } };
      }
      return run();
    },
  };
  const holder = { current: successLlm };
  // 稳定的 llm 服务：内部转发到当前实现，便于测试中途替换。
  const llm = { stream: (options) => holder.current.stream(options) };
  const services = { compaction: engine, llm, sessionQuery: { readSession: async () => ({ events: [] }) } };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, logger: ctx.logger });
  const agent = {
    session: {
      id: 'session-timeout-test',
      requestContext: () => ({ contextWindow: 1_000_000 }),
      requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'max' }, tools: [] }),
      surface: { replaceGeneration: 1 },
      append: () => ({ seq: 1 }),
      toolHistory: () => [],
    },
    ctx: { get: () => undefined },
    options: { provider: 'p', model: 'm' },
  };
  return { driver, engine, agent, engineCalls, llmCalls, setLlm: (next) => { holder.current = next; } };
}

test('1.43.0：单次摘要超时 → 退到分块并合成成功；该会话被记住，后续不再试单次', async () => {
  const { driver, engine, agent, engineCalls, llmCalls } = makeTimeoutFallbackEnvironment();
  driver.patchEngine(engine);
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello world' }] }] };

  const result = await engine.summarize(input, agent);
  assert.ok(result !== undefined);
  assert.equal(engineCalls.summarize, 2, '一次单次摘要（超时）+ 一次分块总摘要');
  assert.ok(llmCalls.length >= 1, '段摘要应通过 llm.stream 执行');

  // 会话已被记住：第二次直接走分块（不再浪费一次注定超时的单次请求）。
  const before = engineCalls.summarize;
  const beforeLlm = llmCalls.length;
  await engine.summarize(input, agent);
  assert.equal(engineCalls.summarize, before + 1, '只应多一次分块总摘要，不再有单次尝试');
  assert.ok(llmCalls.length > beforeLlm, '第二次仍走段摘要');
});

test('1.43.0：段摘要超时**不**被当可回退（不二分、不偷偷吞掉），原样失败', async () => {  // 先让会话被记住（第一次单次摘要超时 → 回退分块并记住），之后段摘要超时必须原样失败，
  // 而不是把「上游慢」误当「段太大」去二分——否则会放大等待并掩盖上游问题。
  const env = makeTimeoutFallbackEnvironment();
  env.driver.patchEngine(env.engine);
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] };
  const first = await env.engine.summarize(input, env.agent);
  assert.ok(first !== undefined, '第一次应通过分块成功并记住会话');

  let segmentCalls = 0;
  env.setLlm({
    stream() {
      segmentCalls += 1;
      async function* run() {
        throw new Error('pi-ai stream idle timeout after 300000ms');
      }
      return run();
    },
  });
  await assert.rejects(() => env.engine.summarize(input, env.agent), /timeout/i);
  assert.equal(segmentCalls, 1, '段摘要超时应一次失败，不得二分重试');
});

test('1.45.7：单次摘要的不可恢复失败必须留痕（journal single-shot-failed + diag 计数）', async () => {
  // 现场（2026-12-10 沙箱回放）：压缩只留下 `Connection error.`，分不清死在单次还是分块、
  // 是模型调用还是本地逻辑。现在要求：不可恢复的单次失败写 journal，并进 diag。
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-se-single-failed-'));
  const journalPath = path.join(dir, 'compact-journal.jsonl');

  let summarizeCalls = 0;
  const engine = {
    config: { maxTokens: 65_536 },
    compactIfNeeded: async () => null,
    summarize: async () => {
      summarizeCalls += 1;
      const error = new Error('Connection error.');
      error.code = 'TRANSPORT';
      throw error;
    },
  };
  const services = {
    compaction: engine,
    llm: { stream: () => { throw new Error('should not reach chunked'); } },
    sessionQuery: { readSession: async () => ({ events: [] }) },
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, logger: ctx.logger, journalPath });
  const agent = {
    session: {
      id: 'session-single-failed',
      requestContext: () => ({ contextWindow: 1_000_000 }),
      requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'off' }, tools: [] }),
      surface: { replaceGeneration: 1 },
      append: () => ({ seq: 1 }),
      toolHistory: () => [],
    },
    ctx: { get: () => undefined },
    options: { provider: 'p', model: 'm' },
  };
  driver.patchEngine(engine);

  await assert.rejects(
    () => engine.summarize({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }, agent),
    /Connection error/,
  );
  assert.equal(summarizeCalls, 3, 'TRANSPORT 属暂时性失败，单次摘要会先重试（3 次）再判失败；不回落分块');

  const entries = fs.readFileSync(journalPath, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.kind === 'single-shot-failed');
  assert.equal(entries.length, 1, 'journal 必须有一条 single-shot-failed');
  assert.equal(entries[0].sessionId, 'session-single-failed');
  assert.equal(entries[0].code, 'TRANSPORT');
  assert.match(entries[0].message, /Connection error/);
  assert.equal(typeof entries[0].estimated, 'number', '必须带走估算值，便于判断是否临界');

  const diag = driver.diag();
  assert.equal(diag.singleShotFailures, 1);
  assert.equal(diag.lastSingleShotFailure?.sessionId, 'session-single-failed');
  assert.equal(diag.lastSingleShotFailure?.code, 'TRANSPORT');
  fs.rmSync(dir, { recursive: true, force: true });
});
