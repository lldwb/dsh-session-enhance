/**
 * 1.37.0：绕开 `llm-retry mode: "always"` 的重试风暴。
 *
 * 现场（2026-12-03 00:38，session-6b630cba 与 8aa0c69b **同时**卡死）：
 * - 上游 400：`Your request resulted in more tokens than this model's maximum context length allows.`
 *   （`code: CONTEXT_WINDOW_EXCEEDED`）；
 * - profile 的 `llm-pi-ai` 是 `retryPolicy.mode: "always"`，把这个**不可恢复**的错当可重试，
 *   10 秒一次重试了 **1623 次**（另一会话 649 次），直到用户手动中止；
 * - L3 溢出恢复挂在 `agent/request-error`，而那个事件在 retry 层就被消化了 → **永远收不到**。
 *
 * 所以改为观察 `session/event` 的 `llm/retry`：看到超限就主动压缩（同一轮限 2 次），
 * 让后续重试的请求真的变小。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isOverflowFailure } from '../lib/compact/overflow.mjs';

/** 复刻 host.mjs `onSessionEvent` 的判据与限流。 */
function shouldCompactOnRetry({ event, state }) {
  if (event?.type !== 'llm/retry') return false;
  if (!isOverflowFailure(event.data?.failure)) return false;
  const turn = Number(event.data?.turn);
  if (state.lastOverflowTurn !== turn) {
    state.lastOverflowTurn = turn;
    state.overflowCompactions = 0;
  }
  if ((state.overflowCompactions ?? 0) >= 2) return false;
  state.overflowCompactions = (state.overflowCompactions ?? 0) + 1;
  return true;
}

/** 造一条 llm/retry 事件。 */
function retryEvent(failure, turn = 633) {
  return { type: 'llm/retry', data: { turn, retry: 1, provider: 'sub2api', failure } };
}

const OVERFLOW = {
  message: '400 {"error":{"message":"Your request resulted in more tokens than this model\'s maximum context length allows. Please reduce the length of the messages or run compaction.","type":"invalid_request_error"}}',
  code: 'CONTEXT_WINDOW_EXCEEDED',
};

test('1.37.0：超限重试 → 触发压缩（这就是重试风暴的解药）', () => {
  const state = { lastOverflowTurn: null, overflowCompactions: 0 };
  assert.equal(shouldCompactOnRetry({ event: retryEvent(OVERFLOW), state }), true);
});

test('1.37.0：同一轮最多压 2 次（避免与 retry 循环互相打架）', () => {
  const state = { lastOverflowTurn: null, overflowCompactions: 0 };
  assert.equal(shouldCompactOnRetry({ event: retryEvent(OVERFLOW), state }), true);
  assert.equal(shouldCompactOnRetry({ event: retryEvent(OVERFLOW), state }), true);
  assert.equal(shouldCompactOnRetry({ event: retryEvent(OVERFLOW), state }), false, '第 3 次不再压');
});

test('1.37.0：换一轮 → 计数重置，重新给 2 次机会', () => {
  const state = { lastOverflowTurn: null, overflowCompactions: 0 };
  shouldCompactOnRetry({ event: retryEvent(OVERFLOW, 633), state });
  shouldCompactOnRetry({ event: retryEvent(OVERFLOW, 633), state });
  assert.equal(shouldCompactOnRetry({ event: retryEvent(OVERFLOW, 634), state }), true);
});

test('1.37.0：限流/配额类失败不触发压缩（压缩治不了限流）', () => {
  const state = { lastOverflowTurn: null, overflowCompactions: 0 };
  const rateLimit = { message: '429 {"error":{"message":"Upstream rate limit exceeded"}}', code: 'RATE_LIMITED' };
  assert.equal(shouldCompactOnRetry({ event: retryEvent(rateLimit), state }), false);
});

test('1.37.0：非 llm/retry 事件不受影响', () => {
  const state = { lastOverflowTurn: null, overflowCompactions: 0 };
  assert.equal(shouldCompactOnRetry({ event: { type: 'llm/retry-started', data: {} }, state }), false);
  assert.equal(shouldCompactOnRetry({ event: { type: 'step/start', data: {} }, state }), false);
});
