/**
 * 1.41.7：压缩摘要请求的 reasoningEffort 修复。
 *
 * 现场：322/412 条 `compaction/end.error` 是上游 400（reasoningEffort 非法/缺失），
 * 只出现在压缩路径；正常回合都显式带 `max` 并成功。这里钉住补值策略与包装行为。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SUMMARY_REASONING_FALLBACK,
  installCompactionReasoningEffort,
  summaryReasoningEffort,
  withSummaryReasoning,
} from '../lib/compact/summary-effort.mjs';

/** 造一个带 requestHeader 的 agent。 */
function agentWith(effort) {
  return { session: { requestHeader: () => ({ config: { reasoningEffort: effort } }) } };
}

test('1.41.7：摘要 effort 优先用会话当前值', () => {
  assert.equal(summaryReasoningEffort(agentWith('max')), 'max');
  assert.equal(summaryReasoningEffort(agentWith('high')), 'high');
});

test('1.41.7：off / minimal / 缺失 / 读取抛错 → 回退 low（off 会被适配层翻译成省略）', () => {
  assert.equal(summaryReasoningEffort(agentWith('off')), SUMMARY_REASONING_FALLBACK);
  assert.equal(summaryReasoningEffort(agentWith('minimal')), SUMMARY_REASONING_FALLBACK);
  assert.equal(summaryReasoningEffort(agentWith(undefined)), SUMMARY_REASONING_FALLBACK);
  assert.equal(summaryReasoningEffort(undefined), SUMMARY_REASONING_FALLBACK);
  const broken = { session: { requestHeader() { throw new Error('disposed'); } } };
  assert.equal(summaryReasoningEffort(broken), SUMMARY_REASONING_FALLBACK);
});

test('1.41.7：withSummaryReasoning 不覆盖显式 effort、不改入参', () => {
  const explicit = { purpose: 'compaction', reasoningEffort: 'xhigh' };
  assert.equal(withSummaryReasoning(explicit, agentWith('max')), explicit, '显式值原样返回');
  const options = { purpose: 'compaction' };
  const next = withSummaryReasoning(options, agentWith('max'));
  assert.equal(next.reasoningEffort, 'max');
  assert.equal(options.reasoningEffort, undefined, '不得修改入参');
  assert.equal(next.purpose, 'compaction');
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
  assert.equal(calls.at(-1).reasoningEffort, 'max');
  assert.equal(compaction.reasoningEffort, undefined, '不得改调用方 options');

  void llm.stream({ purpose: 'chat', sessionId: 's1' });
  assert.equal(calls.at(-1).reasoningEffort, undefined, '普通请求不动');

  void llm.stream({ purpose: 'compaction', sessionId: 's1', reasoningEffort: 'high' });
  assert.equal(calls.at(-1).reasoningEffort, 'high', '显式值不被覆盖');

  void llm.stream({ purpose: 'compaction', sessionId: 'unknown' });
  assert.equal(calls.at(-1).reasoningEffort, SUMMARY_REASONING_FALLBACK, '找不到 agent 时回退');

  for (const dispose of disposers) dispose();
  assert.equal(llm.stream, original, '卸载后恢复原方法');
});

test('1.41.7：没有 llm 服务时安装是 no-op，不抛错', () => {
  const ctx = { get: () => undefined, effect: () => {} };
  const dispose = installCompactionReasoningEffort(ctx, {});
  assert.equal(typeof dispose, 'function');
  assert.doesNotThrow(() => dispose());
});
