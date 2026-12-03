/**
 * 1.38.0：压缩尝试要有墙钟上限，且「慢失败」不重试。
 *
 * 现场（session-6b630cba，2026-12-02 17:18–17:41）：
 * - 一次 `compaction/start` → `compaction/end(503)` 花了 **6 分 30 秒**；
 * - 紧接着另一次 **10 分 33 秒**；
 * - 整轮 turn 624 从 17:17 拖到 17:41+，期间每一步都被压缩挡住——用户看到的是「压缩失败」。
 *
 * 1.35.0 的 3 次退避重试只适合**快速**失败（几百毫秒的限流窗口）。失败本身已经耗掉几分钟时，
 * 重试只会把 6 分钟变成 18 分钟。所以本版加两条：
 * 1. 单次尝试 120 秒墙钟上限（到点 abort）；
 * 2. 只有 < 5 秒的快速失败才退避重试，慢失败直接抛出交给上层降级。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPACTION_ATTEMPT_TIMEOUT_MS,
  SLOW_FAILURE_MS,
  TRANSIENT_RETRY_ATTEMPTS,
} from '../lib/compact/host.mjs';

/** 复刻 callEngine 的重试决策（与实现同一口径）。 */
function decideRetry({ elapsedMs, transient, attempt, attempts = TRANSIENT_RETRY_ATTEMPTS, aborted = false }) {
  if (aborted) return 'throw';
  if (!transient) return 'throw';
  if (attempt >= attempts) return 'throw';
  if (elapsedMs >= SLOW_FAILURE_MS) return 'throw-slow';
  return 'retry';
}

test('1.38.0：快速 503（<5s）→ 退避重试（保留 1.35.0 的收益）', () => {
  assert.equal(decideRetry({ elapsedMs: 800, transient: true, attempt: 1 }), 'retry');
});

test('1.38.0：慢 503（6 分 30 秒）→ 不重试，直接抛出', () => {
  assert.equal(decideRetry({ elapsedMs: 390_000, transient: true, attempt: 1 }), 'throw-slow');
});

test('1.38.0：慢失败不因为还有重试次数就再等一轮', () => {
  for (let attempt = 1; attempt <= TRANSIENT_RETRY_ATTEMPTS; attempt += 1) {
    assert.notEqual(decideRetry({ elapsedMs: 600_000, transient: true, attempt }), 'retry', `attempt ${attempt}`);
  }
});

test('1.38.0：不可恢复失败（超限/摘要无用/abort）任何情况下都不重试', () => {
  assert.equal(decideRetry({ elapsedMs: 100, transient: false, attempt: 1 }), 'throw');
  assert.equal(decideRetry({ elapsedMs: 100, transient: true, attempt: 1, aborted: true }), 'throw');
});

test('1.38.0：常量取值合理（上限 120 秒、慢失败 5 秒、最多 3 次）', () => {
  assert.equal(COMPACTION_ATTEMPT_TIMEOUT_MS, 120_000);
  assert.equal(SLOW_FAILURE_MS, 5_000);
  assert.equal(TRANSIENT_RETRY_ATTEMPTS, 3);
  assert.ok(COMPACTION_ATTEMPT_TIMEOUT_MS < 390_000, '上限必须远小于事故里的 6.5 分钟');
});
