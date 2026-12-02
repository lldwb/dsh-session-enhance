/**
 * 1.35.0：压缩遇到「暂时性上游失败」（429/503）时带退避重试。
 *
 * 现场依据（2026-12-02，跨 7 个会话统计）：近期 9 次压缩失败里 **8 次是 429/503**
 * （`Upstream rate limit exceeded` / `Service temporarily unavailable`），
 * 用户看到的正是「Compaction could not produce a useful summary」。
 * 官方只给一次机会，于是几百毫秒的限流窗口就让整次压缩白费、上下文继续涨。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isTransientUpstreamFailure, retryBackoffMs } from '../lib/compact/overflow.mjs';

test('1.35.0：429 / 5xx / 连接错误 → 判为暂时性（可重试）', () => {
  for (const message of [
    '429 {"error":{"message":"Upstream rate limit exceeded, please retry later","type":"rate_limit_error"}}',
    '503 {"error":{"message":"Service temporarily unavailable","type":"api_error"}}',
    '502 {"error":{"message":"Upstream service temporarily unavailable","type":"upstream_error"}}',
    'Connection error.',
    'Error: read ECONNRESET',
    'socket hang up',
  ]) {
    assert.equal(isTransientUpstreamFailure(message), true, message);
  }
});

test('1.35.0：abort / 上下文超限 / 摘要无用 → 不重试', () => {
  for (const message of [
    'This operation was aborted',
    'Request aborted',
    '400 maximum context length is 1048576 tokens, but the prompt contains 1049061 input tokens',
    'CONTEXT_WINDOW_EXCEEDED',
    'Compaction could not produce a useful summary. The attempt is recorded in the session log.',
    'summarization truncated at the token cap (incomplete checkpoint)',
    '',
  ]) {
    assert.equal(isTransientUpstreamFailure(message), false, JSON.stringify(message));
  }
});

test('1.35.0：退避是指数增长且有上限（不做无限等待）', () => {
  const fixed = () => 0.5; // 抖动归零，便于断言
  assert.equal(retryBackoffMs({ attempt: 1, random: fixed }), 800);
  assert.equal(retryBackoffMs({ attempt: 2, random: fixed }), 1600);
  assert.equal(retryBackoffMs({ attempt: 3, random: fixed }), 3200);
  // 上限 8s：再多次也不再增长
  assert.equal(retryBackoffMs({ attempt: 10, random: fixed }), 8000);
  // 抖动范围有界（±25%）
  const low = retryBackoffMs({ attempt: 2, random: () => 0 });
  const high = retryBackoffMs({ attempt: 2, random: () => 1 });
  assert.ok(low >= 1200 && low <= 1600, String(low));
  assert.ok(high >= 1600 && high <= 2000, String(high));
});
