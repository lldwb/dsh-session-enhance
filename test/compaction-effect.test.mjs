/**
 * 1.34.0：**阈值不动**（官方 0.6 / 0.8），只优化压缩逻辑的两处：
 *
 * 1. **压缩效果校验**：压完仍 ≥ L1 阈值 = 压缩不足 → 下一次改用 context-overflow 路径
 *    （更大范围），而不是重复温和的 pressure。
 * 2. **预警双判据**：比例 ≥ warningRatio **或** 剩余不足 128k tokens（大窗口下比例太晚）。
 *
 * 这里钉第 1 点的判定逻辑（纯函数式），第 2 点在 client 侧，用常量断言。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_COMPACT_RATIO, DEFAULT_PRUNE_RATIO, DEFAULT_WARNING_RATIO } from '../lib/compact/tiers.mjs';

/** 复刻 host.mjs 里的"压缩是否不足"判据（保持与实现同一口径）。 */
function isInsufficient({ compacted, afterTokens, pruneThresholdTokens }) {
  return compacted === true
    && typeof afterTokens === 'number'
    && typeof pruneThresholdTokens === 'number'
    && afterTokens >= pruneThresholdTokens;
}

test('1.34.0：阈值保持官方默认（0.6 / 0.8），预警 0.9', () => {
  assert.equal(DEFAULT_PRUNE_RATIO, 0.6);
  assert.equal(DEFAULT_COMPACT_RATIO, 0.8);
  assert.equal(DEFAULT_WARNING_RATIO, 0.9);
});

test('1.34.0：压完仍高于 L1 阈值 → 判定为压缩不足（下次走 overflow）', () => {
  // 1M 窗口：L1 = 600,000，L2 = 800,000。压完 750,000 仍高于 L1 → 不足。
  assert.equal(isInsufficient({ compacted: true, afterTokens: 750_000, pruneThresholdTokens: 600_000 }), true);
  // 压完 500,000 已低于 L1 → 足够。
  assert.equal(isInsufficient({ compacted: true, afterTokens: 500_000, pruneThresholdTokens: 600_000 }), false);
  // 没压成（引擎返回 null）→ 不算「不足」，走原有失败/重试语义。
  assert.equal(isInsufficient({ compacted: false, afterTokens: 900_000, pruneThresholdTokens: 600_000 }), false);
  // 拿不到压后测量 → 不误判（宁可当成功，也不无限升级路径）。
  assert.equal(isInsufficient({ compacted: true, afterTokens: null, pruneThresholdTokens: 600_000 }), false);
});

test('1.34.0：不足是"严格达标"判据（等于阈值也算不足，避免边界反复触发）', () => {
  assert.equal(isInsufficient({ compacted: true, afterTokens: 600_000, pruneThresholdTokens: 600_000 }), true);
  assert.equal(isInsufficient({ compacted: true, afterTokens: 599_999, pruneThresholdTokens: 600_000 }), false);
});
