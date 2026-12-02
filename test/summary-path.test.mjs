/**
 * 1.33.0：**不动阈值**、只优化压缩逻辑的验证。
 *
 * 用户要求：阈值不许前移（保持官方 0.6 / 0.8），只改压缩本身。
 * 所以这里钉两件事：① 阈值默认值确实还是 0.6 / 0.8；② 摘要请求的「走单次还是分块」
 * 由**保守估算**决定（乘安全系数），临界案例被主动推去分块，而不是赌它能发出去。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_COMPACT_RATIO, DEFAULT_PRUNE_RATIO } from '../lib/compact/tiers.mjs';
import {
  ESTIMATE_SAFETY_FACTOR,
  decideSummaryPath,
  estimateSummaryInputTokens,
  estimateSummaryInputTokensSafe,
} from '../lib/compact/summarizer.mjs';

test('1.33.0：阈值保持官方默认（不前移）', () => {
  assert.equal(DEFAULT_PRUNE_RATIO, 0.6);
  assert.equal(DEFAULT_COMPACT_RATIO, 0.8);
});

test('1.33.0：安全估算 = 裸估算 × 系数（向上取整），防止中文/JSON 低估导致超窗', () => {
  const input = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(4000) }] }],
    tools: [],
  };
  const raw = estimateSummaryInputTokens(input, undefined);
  const safe = estimateSummaryInputTokensSafe(input, undefined);
  assert.equal(safe, Math.ceil(raw * ESTIMATE_SAFETY_FACTOR));
  assert.ok(safe > raw, '保守估算必须不小于裸估算');
  assert.ok(ESTIMATE_SAFETY_FACTOR >= 1.2 && ESTIMATE_SAFETY_FACTOR <= 1.5, '系数应在 1.2~1.5 之间（可解释）');
});

test('1.33.0：预判——装得下走单次，装不下直接分块（临界案例不再赌）', () => {
  // 预算 934,464（1M 窗口）；单次上限 250,000。
  assert.equal(decideSummaryPath({ estimated: 200_000, available: 934_464, singleShotMaxTokens: 250_000 }).singleShot, true);
  // 超过单次上限 → 分块。
  const over = decideSummaryPath({ estimated: 300_000, available: 934_464, singleShotMaxTokens: 250_000 });
  assert.equal(over.singleShot, false);
  assert.ok(over.reason.includes('>cap'), over.reason);
  // 超过可用预算 → 分块（即使没超单次上限）。
  const noRoom = decideSummaryPath({ estimated: 400_000, available: 300_000, singleShotMaxTokens: 500_000 });
  assert.equal(noRoom.singleShot, false);
});

test('1.33.0：拿不到预算/估算时保持原有行为（走单次，交给官方与失败回退）', () => {
  assert.equal(decideSummaryPath({ estimated: 100, available: undefined }).singleShot, true);
  assert.equal(decideSummaryPath({ estimated: undefined, available: 100_000 }).singleShot, true);
  assert.equal(decideSummaryPath({}).singleShot, true);
});
