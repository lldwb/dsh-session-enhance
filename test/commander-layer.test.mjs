/**
 * 与 `dsh-commander-mode` 分层压缩策略联动的测试（1.32.0）。
 *
 * 钉两件事：① 能通过 `agentPresets.serviceFor(agent, 'commanderCompaction')` 拿到层级策略，
 * 并按层覆盖阈值；② 拿不到时完全回退到用户配置的全局比例（两个插件互不依赖）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCompactionDriver } from '../lib/compact/host.mjs';

/**
 * 造一个最小 ctx：`get` 返回指定服务表；`agentPresets.serviceFor` 按 agent 返回层级策略。
 *
 * @param {{ policy?: object, ratios?: object }} options - 选项。
 * @returns {object} ctx。
 */
function makeCtx({ policy, ratios } = {}) {
  const services = {
    agentPresets: {
      serviceFor: (agent, name) => (name === 'commanderCompaction' && policy !== undefined ? { policyFor: () => policy } : undefined),
    },
    commanderSettings: { options: () => ({ supervisor: {} }) },
  };
  return {
    get: (name) => services[name],
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    on: () => () => {},
    onAny: () => () => {},
    inject: (names, callback) => { callback({ get: (n) => services[n] }); },
    _services: services,
  };
}

const agent = { session: { id: 's-1', requestHeader: () => ({ delegationDepth: 1 }) } };

test('1.32.0：拿到 commanderCompaction 时按层覆盖阈值（decide 走 agent 视角）', () => {
  const policy = { level: 'lead', label: '小组长', pruneRatio: 0.5, compactRatio: 0.68, warningRatio: 0.85, summaryFocus: '任务书', keepNotes: '保留路径' };
  const ctx = makeCtx({ policy });
  // tokenMeter：窗口 1,000,000，当前 660,000 → 全局 0.7 阈值（700,000）不动，
  // 但小组长层 0.68 阈值（680,000）应该已经触发 COMPACT。
  ctx._services.tokenMeter = {
    measure: () => ({ totalTokens: 660_000 }),
  };
  const session = {
    id: 's-1',
    requestHeader: () => ({ delegationDepth: 1, config: {} }),
    requestContext: () => ({ contextWindow: 1_000_000 }),
  };
  const agent = { session, ctx: { get: (name) => ctx._services[name] } };
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, readTierRatios: () => ({ pruneRatio: 0.5, compactRatio: 0.7 }) });
  const decision = driver.decide(agent);
  // 关键断言：阈值来自小组长层（0.68 → 680,000），而不是全局 0.7（700,000）。
  assert.equal(decision.compactThresholdTokens, 680_000, JSON.stringify(decision));
  assert.equal(decision.pruneThresholdTokens, 500_000, JSON.stringify(decision));
  assert.equal(decision.tier, 'prune', '660k 过了 L1 但没到 L2');
});

test('1.32.0：没有该服务时回退全局配置（不报错、不改变行为）', () => {
  const ctx = makeCtx({});
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, readTierRatios: () => ({ pruneRatio: 0.42, compactRatio: 0.61 }) });
  const described = driver.describe();
  assert.equal(described.pruneRatio, 0.42);
  assert.equal(described.compactRatio, 0.61);
});

test('1.32.0：serviceFor 抛错时按"没有服务"处理（绝不冒泡）', () => {
  const ctx = makeCtx({});
  ctx.get = (name) => (name === 'agentPresets'
    ? { serviceFor() { throw new Error('preset gone'); } }
    : undefined);
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => true, readTierRatios: () => ({ pruneRatio: 0.5, compactRatio: 0.7 }) });
  assert.equal(driver.describe().compactRatio, 0.7);
});
