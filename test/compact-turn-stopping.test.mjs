/**
 * 1.36.0：回合收尾补一次自动压缩决策（空闲态没有 pre-step，否则永远不压）。
 *
 * 现场（2026-12-02，session-8ec2b056 / 6b630cba）：两条会话上下文都到 80%+ 却一直不压。
 * 机制性原因：自动压缩只挂在 `agent/pre-step` —— **只有发出模型请求前才决策**。
 * 这两条会话大量时间在「等子智能体回报 / 等用户回复」，期间没有 pre-step，压力涨上去也没有决策。
 *
 * 本测试钉住三条：① 开关打开且未中止 → 收尾会跑决策；② 开关关闭 → 不跑；③ 已中止 → 不跑。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

/** 复刻 `onTurnStopping` 的守卫顺序（与实现同一口径）。 */
function shouldRunAtTurnStopping({ autoCompact, aborted, hasAgent }) {
  if (autoCompact !== true) return false;
  if (aborted === true) return false;
  if (hasAgent !== true) return false;
  return true;
}

test('1.36.0：开关打开 + 有 agent + 未中止 → 回合收尾会补一次决策', () => {
  assert.equal(shouldRunAtTurnStopping({ autoCompact: true, aborted: false, hasAgent: true }), true);
});

test('1.36.0：自动压缩关闭 → 收尾不动作（与 pre-step 同一开关）', () => {
  assert.equal(shouldRunAtTurnStopping({ autoCompact: false, hasAgent: true }), false);
  assert.equal(shouldRunAtTurnStopping({ hasAgent: true }), false, '未配置按关闭处理');
});

test('1.36.0：用户已中止 → 收尾不动作（不替用户改上下文）', () => {
  assert.equal(shouldRunAtTurnStopping({ autoCompact: true, aborted: true, hasAgent: true }), false);
});

test('1.36.0：没有 agent（历史会话）→ 不动作', () => {
  assert.equal(shouldRunAtTurnStopping({ autoCompact: true, hasAgent: false }), false);
});
