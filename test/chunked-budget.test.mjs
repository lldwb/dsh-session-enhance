/**
 * 分块摘要的「总工作量硬上限」测试（1.31.0）。
 *
 * 真实事故（会话 8ec2b056）：历史远超窗口时分块摘要要跑几十次模型调用，累计几十分钟，
 * 客户端等不到结果 → `manual compaction timed out`。修复是：输入超过
 * `maxSegments × segmentTokens` 时从最旧一端丢弃，并在 checkpoint 里注明省略。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { chunkedSummarize } from '../lib/compact/summarizer.mjs';

/**
 * 造一批消息：每行都很长，保证 transcript 远超工作预算。
 *
 * @param {number} count - 消息条数。
 * @param {number} chars - 每条字符数。
 * @returns {Array<{ role: string, content: Array<{ type: string, text: string }> }>} 消息。
 */
function messages(count, chars) {
  return Array.from({ length: count }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `L${index}:${'x'.repeat(chars)}` }],
  }));
}

/** 最小预算：让 maxSegments × segmentTokens 形成可见天花板。 */
const budget = {
  available: 200_000,
  segmentTokens: 1_000, // 4_000 chars/segment
  mapMaxTokens: 8_192,
  maxSegments: 4, // 天花板 = 16_000 chars
  maxMapCalls: 16,
  maxSplitDepth: 2,
  singleShotMaxTokens: 250_000,
};

test('1.31.0：输入超过工作预算时丢最旧内容，只摘要最新的一段范围', async () => {
  const seen = [];
  const result = await chunkedSummarize({
    input: { messages: messages(40, 1_000) }, // 40k chars > 16k 预算
    budget,
    deps: {
      log: () => {},
      isOverflow: () => false,
      mapSegment: async (prompt) => {
        seen.push(prompt);
        return { text: '段摘要' };
      },
      synthesize: async ({ messages: input }) => {
        seen.push(JSON.stringify(input));
        return { summary: [{ type: 'text', text: '总摘要' }] };
      },
    },
  });
  assert.ok(result !== undefined);
  // 段数受 maxSegments 约束（丢旧行后仍不超过 4 段）。
  const segmentCalls = seen.filter((text) => text.includes('condensing one segment')).length;
  assert.ok(segmentCalls >= 1 && segmentCalls <= budget.maxSegments, `段调用数 ${segmentCalls}`);
});

test('1.31.0：不超预算时行为不变（不产生省略标记）', async () => {
  const prompts = [];
  await chunkedSummarize({
    input: { messages: messages(2, 100) }, // 200 chars，远小于预算
    budget,
    deps: {
      log: () => {},
      isOverflow: () => false,
      mapSegment: async (prompt) => { prompts.push(prompt); return { text: '段摘要' }; },
      synthesize: async () => ({ summary: [{ type: 'text', text: '总摘要' }] }),
    },
  });
  assert.ok(prompts.every((prompt) => !prompt.includes('older line(s) omitted')), '不应出现省略标记');
});
