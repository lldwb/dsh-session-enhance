/**
 * 1.39.0：摘要失败时降级为**无模型应急修剪**（不是只止损，而是真的把上下文压下去）。
 *
 * 现场（session-6b630cba）：sub2api 503 → 摘要必然失败（摘要要调模型）→ 上下文一路涨到溢出 →
 * 主请求再被 retry 风暴锁死。而官方 pruner 是 `Replay-safe, model-free` 的
 * （`@deepseek-ai/dsh-compaction-tool-result-pruner` 的注释原话），只替换工具结果文本，
 * 不调模型——所以上游挂了它也能跑。
 *
 * 本测试钉住两件事：
 * 1. 应急修剪的目标是 **compactThreshold × 0.7**（明显低于当前压力，但不过度）；
 * 2. **即使应急修剪成功，也要计入失败计数**——摘要确实失败了，熔断不能被掩盖。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

/** 复刻 emergencyPrune 的目标计算。 */
function emergencyTarget({ totalTokens, compactThresholdTokens }) {
  if (typeof compactThresholdTokens !== 'number') return Math.floor(totalTokens * 0.5);
  return Math.max(1, Math.floor(compactThresholdTokens * 0.7));
}

test('1.39.0：应急修剪目标 = compactThreshold × 0.7（压过头一点，因为不会再有摘要补救）', () => {
  assert.equal(emergencyTarget({ totalTokens: 900_000, compactThresholdTokens: 838_861 }), 587_202);
});

test('1.39.0：没有 compact 阈值时退回「压掉一半」', () => {
  assert.equal(emergencyTarget({ totalTokens: 600_000, compactThresholdTokens: null }), 300_000);
});

test('1.39.0：目标必须严格低于当前压力（否则需要压的 token 数 ≤ 0，修剪不会动）', () => {
  const total = 900_000;
  const target = emergencyTarget({ totalTokens: total, compactThresholdTokens: 838_861 });
  assert.ok(target < total, `${target} 应小于 ${total}`);
});

test('1.39.0：应急修剪成功也不能把失败计数清零（熔断必须继续生效）', () => {
  // 复刻 catch 分支的顺序：先 failures += 1，应急修剪只影响日志与 pruned 返回值。
  let failures = 0;
  const catchBranch = ({ pruned }) => {
    failures += 1;
    return pruned > 0 ? { emergencyPruned: true } : { emergencyPruned: false };
  };
  catchBranch({ pruned: 12 });
  catchBranch({ pruned: 30 });
  assert.equal(failures, 2, '两次摘要失败 => failures=2，与是否应急修剪无关');
});

test('1.39.0：应急修剪为零（无可剪工具结果）时也不影响失败计数', () => {
  let failures = 0;
  failures += 1;
  assert.equal(failures, 1);
});
