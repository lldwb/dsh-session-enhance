/**
 * 1.40.0：压缩时机 / 次数 / 可见进度（A+B+C）。
 *
 * ## 现场（session-3ddd97d9，2026-12-04）
 *
 * - turn 135 跨 **32 分钟**，其中一次自动压缩在 `agent/pre-step` **同步阻塞 753 秒**（12.5 分钟），
 *   期间用户消息进不来 —— 这就是"卡住"的手感。
 * - 前 5 个回合只有 30/171/80/86/99 秒，说明不是整体退化。
 * - 历史同一会话 turn 88：一个回合里**连压 3 次**（824s + 329s + 178s ≈ 22 分钟）。
 *
 * ## 三条改动
 *
 * - **A 推迟**：`pre-step` 只在压力 ≥ `DEFER_COMPACT_RATIO`（0.9）时当场压（保命）；
 *   其余推迟到 `agent/turn-stopping`（回合间隙，不挡用户消息）。
 * - **B 限次**：同一回合最多压 `MAX_COMPACT_PER_TURN`（1）次，避免"压完不够再压"吃满回合。
 * - **C 可见**：压缩进行中在 `statusFor` 里暴露 `compactionInProgress { startedAt, elapsedMs, phase }`，
 *   推迟/限次的原因通过 `lastDecision.reason` 暴露（`DEFERRED_TO_TURN_STOPPING` /
 *   `COMPACT_LIMIT_PER_TURN`）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFER_COMPACT_RATIO, MAX_COMPACT_PER_TURN } from '../lib/compact/host.mjs';
import { REASON, TIER } from '../lib/compact/tiers.mjs';

/** 复刻 `nearOverflow()`。 */
function nearOverflow(decision) {
  const ratio = decision?.ratio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return true;
  return ratio >= DEFER_COMPACT_RATIO;
}

/** 复刻 runAutoTier 里的两道闸门。 */
function gate({ phase, ratio, compactTurn, compactCount, turn }) {
  const sameTurn = compactTurn !== null && compactTurn === turn;
  if (sameTurn && (compactCount ?? 0) >= MAX_COMPACT_PER_TURN) {
    return { action: 'skip', reason: REASON.COMPACT_LIMIT_PER_TURN };
  }
  if (phase !== 'turn-stopping' && !nearOverflow({ ratio })) {
    return { action: 'defer', reason: REASON.DEFERRED_TO_TURN_STOPPING };
  }
  return { action: 'compact' };
}

test('1.40.0：pre-step 压力 0.82（刚过 L2 阈值）→ 推迟到回合收尾', () => {
  const result = gate({ phase: 'pre-step', ratio: 0.82, compactTurn: null, compactCount: 0, turn: 10 });
  assert.equal(result.action, 'defer');
  assert.equal(result.reason, REASON.DEFERRED_TO_TURN_STOPPING);
});

test('1.40.0：pre-step 压力 0.95（接近溢出）→ 当场压（保命路径不能推迟）', () => {
  const result = gate({ phase: 'pre-step', ratio: 0.95, compactTurn: null, compactCount: 0, turn: 10 });
  assert.equal(result.action, 'compact');
});

test('1.40.0：turn-stopping 阶段的 0.82 压力 → 正常压缩（这才是主战场）', () => {
  const result = gate({ phase: 'turn-stopping', ratio: 0.82, compactTurn: null, compactCount: 0, turn: 10 });
  assert.equal(result.action, 'compact');
});

test('1.40.0：同一回合压过一次后，第二/第三次一律跳过（现场 turn 88 连压 3 次）', () => {
  const result = gate({ phase: 'turn-stopping', ratio: 0.95, compactTurn: 88, compactCount: 1, turn: 88 });
  assert.equal(result.action, 'skip');
  assert.equal(result.reason, REASON.COMPACT_LIMIT_PER_TURN);
});

test('1.40.0：换回合后额度重置（不会永久不再压）', () => {
  const result = gate({ phase: 'turn-stopping', ratio: 0.95, compactTurn: 88, compactCount: 1, turn: 89 });
  assert.equal(result.action, 'compact');
});

test('1.40.0：拿不到比例时按"接近溢出"处理（保守：宁可当场压，也不要请求 400）', () => {
  assert.equal(nearOverflow({ ratio: null }), true);
  assert.equal(nearOverflow({}), true);
  assert.equal(nearOverflow({ ratio: Number.NaN }), true);
  assert.equal(nearOverflow({ ratio: 0.5 }), false);
});

test('1.40.0：常量取值合理（0.9 保命线、每回合 1 次）', () => {
  assert.equal(DEFER_COMPACT_RATIO, 0.9);
  assert.equal(MAX_COMPACT_PER_TURN, 1);
  // 不能把保命线设到用户配置的 L2 阈值（0.8）以下，否则"推迟"永远不生效。
  assert.ok(DEFER_COMPACT_RATIO > 0.8);
});

test('1.40.0：两个新 reason 都已导出（UI/日志可读）', () => {
  assert.equal(REASON.DEFERRED_TO_TURN_STOPPING, 'DEFERRED_TO_TURN_STOPPING');
  assert.equal(REASON.COMPACT_LIMIT_PER_TURN, 'COMPACT_LIMIT_PER_TURN');
  assert.equal(TIER.COMPACT, 'compact');
});
