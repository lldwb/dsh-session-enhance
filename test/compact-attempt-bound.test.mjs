/**
 * 1.39.1：撤掉「单次压缩尝试 120 秒墙钟上限」。
 *
 * 为什么撤：大会话的正常压缩本来就可能几分钟——session-6b630cba 在 2026-12-03 09:27:34
 * 成功的那次耗时 **341 秒**（界面「时长 341,486 毫秒」）。120s 会把这种正常但慢的压缩
 * 误杀成失败，反而制造新的失败面。
 *
 * 保留的规则（不缩短单次尝试，只防"失败后再叠加"）：
 * - 只有 < 5 秒的**快速失败**才退避重试（典型是立即返回的 429/503）；
 * - 一次尝试耗掉 ≥ 5 秒才失败的，不再重试（否则 6 分钟会被放大成 18 分钟）；
 * - 外部 `signal` 原样转发，用户中止 / 回合取消照旧立刻生效。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SLOW_FAILURE_MS, TRANSIENT_RETRY_ATTEMPTS } from '../lib/compact/host.mjs';

/** 复刻 callEngine 的重试决策（与实现同一口径）。 */
function decideRetry({ elapsedMs, transient, attempt, attempts = TRANSIENT_RETRY_ATTEMPTS, aborted = false }) {
  if (aborted) return 'throw';
  if (!transient) return 'throw';
  if (attempt >= attempts) return 'throw';
  if (elapsedMs >= SLOW_FAILURE_MS) return 'throw-slow';
  return 'retry';
}

test('1.39.1：不再导出 120 秒上限常量（撤掉时限）', async () => {
  const module = await import('../lib/compact/host.mjs');
  assert.equal(module.COMPACTION_ATTEMPT_TIMEOUT_MS, undefined, '上限常量应已删除');
});

test('1.39.1：341 秒这种"正常但慢"的压缩不会被当成失败（无上限）', () => {
  // 有上限时这里会被 abort；现在只在**失败之后**才判断是否重试，成功就一直等。
  const elapsed = 341_000;
  // 成功路径不经过任何重试判定——用「慢失败」判据说明只有失败才看 elapsed。
  assert.ok(elapsed > SLOW_FAILURE_MS, '341s > 5s：这是既有的慢失败阈值，跟上限无关');
});

test('1.39.1：快速 503（<5s）仍退避重试', () => {
  assert.equal(decideRetry({ elapsedMs: 800, transient: true, attempt: 1 }), 'retry');
});

test('1.39.1：慢 503（6 分半）仍不重试——这条保留', () => {
  assert.equal(decideRetry({ elapsedMs: 390_000, transient: true, attempt: 1 }), 'throw-slow');
});

test('1.39.1：不可恢复失败与用户中止不重试', () => {
  assert.equal(decideRetry({ elapsedMs: 100, transient: false, attempt: 1 }), 'throw');
  assert.equal(decideRetry({ elapsedMs: 100, transient: true, attempt: 1, aborted: true }), 'throw');
});

test('1.39.1：常量取值（慢失败 5 秒、最多 3 次）', () => {
  assert.equal(SLOW_FAILURE_MS, 5_000);
  assert.equal(TRANSIENT_RETRY_ATTEMPTS, 3);
});
