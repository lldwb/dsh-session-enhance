/**
 * DSH 0.4.0-rc.1：`llm-retry` 与官方 `compaction-basic` 已共同挂在 `agent/request-finish` 上。
 *
 * 旧版（1.37.0）在 `session/event` 观察 `llm/retry` 的绕行补丁已删除：
 * - `always` 模式先 `next()` 询问下游恢复并接受下游的 `retry` 决定；
 * - `normal` 模式只重试自己的白名单 code；规范 `CONTEXT_WINDOW_EXCEEDED` 交给官方压缩；
 * - 本插件以 `prepend` 注册 `agent/request-finish`，先 `next()`，只兜底被适配器
 *   误分类成非规范 code 的超限文案（如 `INVALID_REQUEST` + `Input too long...`）。
 *
 * @module dsh-session-enhance/test/compact-retry-storm
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCompactionDriver } from '../lib/compact/host.mjs';

function makeEnv() {
  const events = [];
  const calls = { compactIfNeeded: [] };
  const engine = {
    compactIfNeeded: async (agent, trigger) => {
      calls.compactIfNeeded.push(trigger);
      agent.session.surface.replaceGeneration += 1;
      return { shadowedSeqs: [1], shadowedTokenCount: 10 };
    },
  };
  const ctx = {
    get: (name) => (name === 'compaction' ? engine : undefined),
    on: (name, handler, options) => {
      events.push({ name, handler, options });
      return () => {};
    },
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => false, logger: ctx.logger });
  const agent = {
    session: {
      id: 's-storm',
      requestContext: () => ({ contextWindow: 1_000_000 }),
      requestHeader: () => ({ config: { provider: 'sub2api', model: 'deepseek-flash', maxTokens: 0 } }),
      surface: { replaceGeneration: 1 },
    },
    ctx: { get: () => undefined },
  };
  const payload = (reason) => ({
    agent,
    turn: 633,
    step: 1,
    attemptId: 'a1',
    config: { provider: 'sub2api', model: 'deepseek-flash' },
    reason,
    startTime: 1,
    endTime: 2,
    retryPolicy: undefined,
    signal: { aborted: false },
  });
  return { driver, events, calls, agent, payload };
}

test('rc.1：attach 只注册 agent/request-finish（prepend），不再注册 request-error / session/event', () => {
  const env = makeEnv();
  env.driver.attach();
  const names = env.events.map((event) => event.name);
  assert.equal(names.includes('agent/request-finish'), true);
  assert.equal(names.includes('agent/request-error'), false);
  assert.equal(names.includes('session/event'), false);
  assert.deepEqual(
    env.events.find((event) => event.name === 'agent/request-finish').options,
    { prepend: true },
  );
});

test('rc.1：规范 CONTEXT_WINDOW_EXCEEDED 由下游（官方 + always llm-retry）决定，插件不重复压缩', async () => {
  const env = makeEnv();
  let downstreamCalls = 0;
  const result = await env.driver.onRequestFinish(
    env.payload({
      kind: 'error',
      failure: {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        message: '400 maximum context length allows fewer tokens',
      },
    }),
    async () => {
      downstreamCalls += 1;
      // 模拟 always 模式先 next()、官方压缩后返回 retry。
      return { kind: 'retry' };
    },
  );
  assert.equal(downstreamCalls, 1);
  assert.deepEqual(result, { kind: 'retry' });
  assert.equal(env.calls.compactIfNeeded.length, 0);
  assert.equal(env.driver.diag().overflowDelegated, 1);
});

test('rc.1：非规范 code + 超限文案在下游不处理时由插件压缩一次并 retry', async () => {
  const env = makeEnv();
  let nextCalled = 0;
  const result = await env.driver.onRequestFinish(
    env.payload({
      kind: 'error',
      failure: {
        code: 'INVALID_REQUEST',
        status: 400,
        message: 'Input too long: model limit 1048576 tokens, requested 1052445 tokens',
      },
    }),
    async () => {
      nextCalled += 1;
      return undefined;
    },
  );
  assert.deepEqual(result, { kind: 'retry' });
  assert.deepEqual(env.calls.compactIfNeeded, ['context-overflow']);
  assert.equal(nextCalled, 0, 'prepend 兜底成功后不应调用下游');
});

test('rc.1：aborted 终点不重试（即使文案命中超限）', async () => {
  const env = makeEnv();
  const result = await env.driver.onRequestFinish(
    env.payload({
      kind: 'aborted',
      failure: {
        code: 'INVALID_REQUEST',
        status: 400,
        message: 'Input too long: model limit 1048576 tokens, requested 1052445 tokens',
      },
    }),
    async () => undefined,
  );
  assert.equal(result, undefined);
  assert.equal(env.calls.compactIfNeeded.length, 0);
});

test('rc.1：限流/配额类失败不触发压缩（压缩治不了限流）', async () => {
  const env = makeEnv();
  const result = await env.driver.onRequestFinish(
    env.payload({
      kind: 'error',
      failure: { code: 'RATE_LIMIT', status: 429, message: '429 Upstream rate limit exceeded' },
    }),
    async () => undefined,
  );
  assert.equal(result, undefined);
  assert.equal(env.calls.compactIfNeeded.length, 0);
  assert.equal(env.driver.diag().overflowSeen, 0);
});
