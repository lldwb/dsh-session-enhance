/**
 * 压缩摘要请求的 reasoningEffort：1.41.7 的补值 + 1.42.0 的「默认 low / 可配置 inherit」。
 *
 * 现场 A（1.41.7）：322/412 条 `compaction/end.error` 是上游 400（reasoningEffort 非法/缺失），
 * 只出现在压缩路径；正常回合都显式带 `max` 并成功。
 *
 * 现场 B（1.42.0，session-9c876ab3）：1.41.7 之后压缩仍然全失败，
 * `compaction/end.error` 变成 `segment summary hit the token cap with no text`——
 * 分段摘要继承会话的 `max`，reasoning 把 8192 输出上限吃光、正文为空。
 * 所以默认改成 `low`，并保留 `inherit` 以便回到旧行为。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_SUMMARY_EFFORT,
  DEFAULT_SEGMENT_OUTPUT_CAP,
  DEFAULT_SEGMENT_OUTPUT_TOKENS,
  SUMMARY_EFFORT_INHERIT,
  SUMMARY_REASONING_FALLBACK,
  installCompactionReasoningEffort,
  normalizeSummaryEffort,
  planSummaryAttempts,
  resolveSummaryEffort,
  summaryReasoningEffort,
  withSummaryReasoning,
} from '../lib/compact/summary-effort.mjs';

/** 造一个带 requestHeader 的 agent。 */
function agentWith(effort) {
  return { session: { requestHeader: () => ({ config: { reasoningEffort: effort } }) } };
}

test('1.41.7：会话 effort 读取（off / minimal / 缺失 / 抛错 → low）', () => {
  assert.equal(summaryReasoningEffort(agentWith('max')), 'max');
  assert.equal(summaryReasoningEffort(agentWith('high')), 'high');
  assert.equal(summaryReasoningEffort(agentWith('off')), SUMMARY_REASONING_FALLBACK);
  assert.equal(summaryReasoningEffort(agentWith('minimal')), SUMMARY_REASONING_FALLBACK);
  assert.equal(summaryReasoningEffort(agentWith(undefined)), SUMMARY_REASONING_FALLBACK);
  assert.equal(summaryReasoningEffort(undefined), SUMMARY_REASONING_FALLBACK);
  const broken = { session: { requestHeader() { throw new Error('disposed'); } } };
  assert.equal(summaryReasoningEffort(broken), SUMMARY_REASONING_FALLBACK);
});

test('1.42.0：normalizeSummaryEffort——inherit 原样、off/minimal 归一 low、非法值回默认', () => {
  assert.equal(normalizeSummaryEffort('inherit'), SUMMARY_EFFORT_INHERIT);
  assert.equal(normalizeSummaryEffort('INHERIT'), SUMMARY_EFFORT_INHERIT);
  assert.equal(normalizeSummaryEffort('minimal'), DEFAULT_SUMMARY_EFFORT);
  assert.equal(normalizeSummaryEffort('off'), DEFAULT_SUMMARY_EFFORT);
  assert.equal(normalizeSummaryEffort('LOW'), 'low');
  assert.equal(normalizeSummaryEffort('max'), 'max');
  assert.equal(normalizeSummaryEffort('  high  '), 'high');
  assert.equal(normalizeSummaryEffort(undefined), DEFAULT_SUMMARY_EFFORT);
  assert.equal(normalizeSummaryEffort(''), DEFAULT_SUMMARY_EFFORT);
  assert.equal(normalizeSummaryEffort('nonsense'), DEFAULT_SUMMARY_EFFORT);
  assert.equal(normalizeSummaryEffort(42), DEFAULT_SUMMARY_EFFORT);
});

test('1.42.0：resolveSummaryEffort——默认用配置值，inherit 才读会话', () => {
  assert.equal(DEFAULT_SUMMARY_EFFORT, 'low');
  assert.equal(resolveSummaryEffort(agentWith('max'), undefined), 'low', '默认不再继承 max');
  assert.equal(resolveSummaryEffort(agentWith('max'), 'medium'), 'medium');
  assert.equal(resolveSummaryEffort(agentWith('max'), 'inherit'), 'max', 'inherit 恢复旧行为');
  assert.equal(resolveSummaryEffort(agentWith('off'), 'inherit'), 'low', '会话 off 时仍回退 low');
  assert.equal(resolveSummaryEffort(undefined, 'inherit'), 'low');
});

test('1.42.0：planSummaryAttempts——首次用配置 effort，输出上限不足时降 low 并放大预算', () => {
  const plan = planSummaryAttempts({ effort: 'low', maxTokens: DEFAULT_SEGMENT_OUTPUT_TOKENS, capMaxTokens: DEFAULT_SEGMENT_OUTPUT_CAP });
  assert.equal(plan.length, 2, '至少两次尝试：首次 + 空正文重试');
  assert.equal(plan[0].effort, 'low');
  assert.equal(plan[0].maxTokens, DEFAULT_SEGMENT_OUTPUT_TOKENS);
  assert.equal(plan[1].effort, 'low');
  assert.ok(plan[1].maxTokens >= 16_384 && plan[1].maxTokens <= DEFAULT_SEGMENT_OUTPUT_CAP, `重试预算 ${plan[1].maxTokens}`);
});

test('1.42.0：planSummaryAttempts——高 effort 时重试会强制降到 low', () => {
  const plan = planSummaryAttempts({ effort: 'max', maxTokens: 8_192, capMaxTokens: 32_768 });
  assert.equal(plan[0].effort, 'max', '首次尊重调用方 effort');
  assert.equal(plan[1].effort, 'low', '空正文重试必须降到 low');
  assert.equal(plan.length, 2, '最多两次（每次模型调用都可能是分钟级）');
});

test('1.42.0：planSummaryAttempts——已在上限且 effort 已是 low 时不重复同样的尝试', () => {
  const plan = planSummaryAttempts({ effort: 'low', maxTokens: 32_768, capMaxTokens: 32_768 });
  assert.equal(plan.length, 1);
  assert.deepEqual({ effort: plan[0].effort, maxTokens: plan[0].maxTokens }, { effort: 'low', maxTokens: 32_768 });
});

test('1.42.0：planSummaryAttempts——inherit 在计划层按默认 low 处理（调用方应先解析）', () => {
  const plan = planSummaryAttempts({ effort: 'inherit', maxTokens: 8_192 });
  assert.equal(plan[0].effort, 'low');
  assert.equal(plan[1].effort, 'low');
});

test('1.42.0：planSummaryAttempts——非法/缺失参数回落到默认值', () => {
  const plan = planSummaryAttempts({});
  assert.equal(plan[0].effort, DEFAULT_SUMMARY_EFFORT);
  assert.equal(plan[0].maxTokens, DEFAULT_SEGMENT_OUTPUT_TOKENS);
  assert.ok(plan[1].maxTokens <= DEFAULT_SEGMENT_OUTPUT_CAP);
  const weird = planSummaryAttempts({ effort: 'weird', maxTokens: -5, capMaxTokens: 0 });
  assert.equal(weird[0].effort, DEFAULT_SUMMARY_EFFORT);
  assert.ok(weird[0].maxTokens >= 1_024);
});

test('1.41.7：withSummaryReasoning 不覆盖显式 effort、不改入参', () => {
  const explicit = { purpose: 'compaction', reasoningEffort: 'xhigh' };
  assert.equal(withSummaryReasoning(explicit, agentWith('max'), 'low'), explicit, '显式值原样返回');
  const options = { purpose: 'compaction' };
  const next = withSummaryReasoning(options, agentWith('max'), undefined);
  assert.equal(next.reasoningEffort, 'low', '1.42.0：默认 low');
  assert.equal(options.reasoningEffort, undefined, '不得修改入参');
  assert.equal(next.purpose, 'compaction');
  assert.equal(withSummaryReasoning(options, agentWith('max'), 'inherit').reasoningEffort, 'max');
});

test('1.41.7：包装只给 purpose=compaction 且缺 effort 的调用补值，并可按卸载恢复', () => {
  const calls = [];
  const llm = {
    // 普通函数（不是 async generator）：包装层同步调用它，用生成器会延迟到迭代才执行。
    stream(options) {
      calls.push(options);
      return (async function* empty() {})();
    },
  };
  const agent = agentWith('max');
  const disposers = [];
  const ctx = {
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agents') return { get: (id) => (id === 's1' ? agent : undefined) };
      return undefined;
    },
    effect(fn) {
      disposers.push(fn());
      return fn;
    },
  };
  const original = llm.stream;
  installCompactionReasoningEffort(ctx, { logger: { debug() {} } });
  assert.notEqual(llm.stream, original, '应包装 stream');

  const compaction = { purpose: 'compaction', sessionId: 's1' };
  void llm.stream(compaction);
  assert.equal(calls.at(-1).reasoningEffort, 'low', '1.42.0：默认补 low，而不是继承 max');
  assert.equal(compaction.reasoningEffort, undefined, '不得改调用方 options');

  void llm.stream({ purpose: 'chat', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, undefined, '普通请求不动');

  void llm.stream({ purpose: 'compaction', sessionId: 's1', reasoningEffort: 'high' });
  assert.equal(calls.at(-1).reasoningEffort, 'high', '显式值不被覆盖');

  void llm.stream({ purpose: 'compaction', sessionId: 'unknown' });
  assert.equal(calls.at(-1).reasoningEffort, 'low', '找不到 agent 时仍是 low');

  for (const dispose of disposers) dispose();
  assert.equal(llm.stream, original, '卸载后恢复原方法');
});

test('1.42.0：包装读 readEffort——inherit 时跟随会话，显式档位覆盖默认', () => {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      return (async function* empty() {})();
    },
  };
  const agent = agentWith('max');
  const ctx = {
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agents') return { get: () => agent };
      return undefined;
    },
    effect(fn) {
      return fn();
    },
  };
  installCompactionReasoningEffort(ctx, { readEffort: () => 'inherit' });
  void llm.stream({ purpose: 'compaction', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, 'max', 'inherit 恢复 1.41.7 行为');

  // 同一实例不会被重复包装：改 readEffort 需要新的 llm 实例。
  const llm2 = { stream(options) { calls.push(options); return (async function* empty() {})(); } };
  const ctx2 = {
    get(name) {
      if (name === 'llm') return llm2;
      if (name === 'agents') return { get: () => agent };
      return undefined;
    },
    effect(fn) {
      return fn();
    },
  };
  installCompactionReasoningEffort(ctx2, { readEffort: () => 'medium' });
  void llm2.stream({ purpose: 'compaction', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, 'medium');
});

test('1.42.0：readEffort 抛错时回落到默认 low', () => {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      return (async function* empty() {})();
    },
  };
  const ctx = {
    get(name) {
      return name === 'llm' ? llm : undefined;
    },
    effect() {},
  };
  installCompactionReasoningEffort(ctx, {
    readEffort: () => {
      throw new Error('config gone');
    },
  });
  void llm.stream({ purpose: 'compaction', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, 'low');
});

test('0.4.0-rc.1：官方 summarizeWithLlm 复制的路由 effort 在插件配置显式档位时被覆盖，inherit 保留', () => {
  const calls = [];
  const routedAgent = {
    session: {
      requestHeader: () => ({
        config: { provider: 'p', model: 'm', reasoningEffort: 'max' },
      }),
    },
  };
  const makeCtx = (llm) => ({
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agents') return { get: () => routedAgent };
      return undefined;
    },
    effect(fn) {
      return fn();
    },
  });
  const base = () => ({ purpose: 'compaction', sessionId: 's1', provider: 'p', model: 'm', reasoningEffort: 'max' });

  // 默认 low：官方复制的同路由 effort 被压回 low。
  const llmLow = { stream(options) { calls.push(options); return (async function* empty() {})(); } };
  installCompactionReasoningEffort(makeCtx(llmLow), {});
  void llmLow.stream(base());
  assert.equal(calls.at(-1).reasoningEffort, 'low');

  // inherit：保留官方路由 effort。
  const llmInherit = { stream(options) { calls.push(options); return (async function* empty() {})(); } };
  installCompactionReasoningEffort(makeCtx(llmInherit), { readEffort: () => 'inherit' });
  void llmInherit.stream(base());
  assert.equal(calls.at(-1).reasoningEffort, 'max');

  // 非复制值（调用方显式传的、与路由不同的 effort）不被覆盖。
  const llmExplicit = { stream(options) { calls.push(options); return (async function* empty() {})(); } };
  installCompactionReasoningEffort(makeCtx(llmExplicit), {});
  void llmExplicit.stream({ ...base(), reasoningEffort: 'high' });
  assert.equal(calls.at(-1).reasoningEffort, 'high');
});

test('1.41.7：没有 llm 服务时安装是 no-op，不抛错', () => {
  const ctx = { get: () => undefined, effect: () => {} };
  const dispose = installCompactionReasoningEffort(ctx, {});
  assert.equal(typeof dispose, 'function');
  assert.doesNotThrow(() => dispose());
});

/** 模拟 Cordis service 代理：每次属性访问都返回新的函数 Proxy（真实行为）。 */
function cordisLikeService(target) {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      if (typeof value === 'function') {
        return new Proxy(value, { apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg, args) });
      }
      return value;
    },
    set(t, prop, value, receiver) {
      return Reflect.set(t, prop, value, receiver);
    },
  });
}

test('1.45.12：Cordis 代理下重复安装只包一层 llm.stream，不再依赖 WeakSet(对象身份)', () => {
  const calls = [];
  const base = {
    stream(options) {
      calls.push(options);
      return (async function* empty() {})();
    },
  };
  const agent = agentWith('max');
  const makeCtx = () => ({
    get(name) {
      if (name === 'llm') return cordisLikeService(base);
      if (name === 'agents') return { get: (id) => (id === 's1' ? agent : undefined) };
      return undefined;
    },
    effect: () => {},
  });
  const original = base.stream;
  const dispose = installCompactionReasoningEffort(makeCtx(), { readEffort: () => 'low' });
  const firstWrapper = base.stream;
  assert.notEqual(firstWrapper, original);
  assert.equal(firstWrapper.name, 'streamWithCompactionEffort');

  // 每次安装都用新的 ctx / 新 Proxy（每次 apply 或测试里 ctx.get 的真实形态）。
  installCompactionReasoningEffort(makeCtx(), { readEffort: () => 'medium' });
  installCompactionReasoningEffort(makeCtx(), { readEffort: () => 'medium' });
  assert.equal(base.stream, firstWrapper, '重复安装不得再叠 wrapper');

  void cordisLikeService(base).stream({ purpose: 'compaction', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, 'low', '仍由第一层 wrapper 生效');

  dispose();
  void cordisLikeService(base).stream({ purpose: 'compaction', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, undefined, '恢复必须穿透代理读到自己的标记并还原官方方法');
});

test('1.45.12：HMR 后旧模块实例的 stream wrapper 被丢弃，从官方方法重装', () => {
  const calls = [];
  const base = Object.create({
    stream(options) {
      calls.push(options);
      return (async function* empty() {})();
    },
  });
  const staleWrapper = function streamWithCompactionEffort() {
    throw new Error('stale stream wrapper must not be called');
  };
  staleWrapper[Symbol.for('dsh-session-enhance.compaction-stream-effort')] = true;
  staleWrapper[Symbol.for('dsh-session-enhance.compaction-stream-effort-instance')] = { token: 'previous-module' };
  base.stream = staleWrapper;
  const agent = agentWith('max');
  const ctx = {
    get(name) {
      if (name === 'llm') return cordisLikeService(base);
      if (name === 'agents') return { get: () => agent };
      return undefined;
    },
    effect: () => {},
  };
  installCompactionReasoningEffort(ctx, { readEffort: () => 'high' });
  assert.notEqual(base.stream, staleWrapper);
  assert.equal(base.stream.name, 'streamWithCompactionEffort');
  void cordisLikeService(base).stream({ purpose: 'compaction', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, 'high');
});
