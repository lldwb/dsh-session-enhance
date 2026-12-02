/**
 * 1.35.0：压缩失败诊断分类（`lastCompactionError` 的判据）。
 *
 * 现场依据：近期 9 次压缩失败里 8 次是 429/503；用户看到的统一文案是
 * "Compaction could not produce a useful summary"，但下一步完全不同：
 * 限流 → 等一会再点；超窗 → 减历史/调阈值；abort → 不是失败；摘要无用 → 换摘要模型。
 *
 * 这里直接测分类判据（与 host.mjs 里 `lastCompactionError` 同一套输入输出口径）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isOverflowFailure, isTransientUpstreamFailure } from '../lib/compact/overflow.mjs';

/** 复刻 host.mjs 的分类顺序（保持与实现同一口径）。 */
function classify(message) {
  if (isTransientUpstreamFailure(message)) return 'UPSTREAM_TRANSIENT';
  if (isOverflowFailure(message)) return 'OVERFLOW';
  if (/abort|cancel/i.test(message)) return 'ABORTED';
  return 'SUMMARY_UNUSABLE';
}

test('1.35.0：429/503 → UPSTREAM_TRANSIENT（建议"稍后再试"）', () => {
  assert.equal(classify('429 {"error":{"message":"Upstream rate limit exceeded","type":"rate_limit_error"}}'), 'UPSTREAM_TRANSIENT');
  assert.equal(classify('503 {"error":{"message":"Service temporarily unavailable","type":"api_error"}}'), 'UPSTREAM_TRANSIENT');
  assert.equal(classify('502 {"error":{"message":"Upstream service temporarily unavailable"}}'), 'UPSTREAM_TRANSIENT');
  assert.equal(classify('Connection error.'), 'UPSTREAM_TRANSIENT');
});

test('1.35.0：上下文超窗 → OVERFLOW（建议减历史/调阈值，而不是重试）', () => {
  assert.equal(classify('400 maximum context length is 1048576 tokens, but the prompt contains 1049061 input tokens'), 'OVERFLOW');
  assert.equal(classify('CONTEXT_WINDOW_EXCEEDED'), 'OVERFLOW');
});

test('1.35.0：用户中止 → ABORTED（不是失败）', () => {
  assert.equal(classify('This operation was aborted'), 'ABORTED');
  assert.equal(classify('Request aborted'), 'ABORTED');
});

test('1.35.0：摘要真的没产出 → SUMMARY_UNUSABLE（建议换摘要模型）', () => {
  assert.equal(classify('summarization truncated at the token cap (incomplete checkpoint)'), 'SUMMARY_UNUSABLE');
  assert.equal(classify('Compaction could not produce a useful summary.'), 'SUMMARY_UNUSABLE');
});

test('1.35.0：四类互斥且覆盖全部现场错误（不会再落到"未知"）', () => {
  const samples = [
    '429 rate limit',
    '400 maximum context length is 1048576 tokens',
    'This operation was aborted',
    'summarization truncated at the token cap',
  ];
  const kinds = samples.map((sample) => classify(sample));
  assert.equal(new Set(kinds).size, 4, JSON.stringify(kinds));
});
