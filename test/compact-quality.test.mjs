/**
 * 1.45.0：压缩质量的四项改动 + 全库取证发现的失败类。
 *
 * ## 改动
 *
 * 1. **摘要输入瘦身**（`lib/compact/shape.mjs`）：tool result 正文与 tool-call
 *    `arguments` 是压缩输入里体积最大、信息密度最低的两类内容，原样送进摘要会
 *    挤掉真正承载意图的对话文本（无关内容保留 + 关键上下文丢失）。
 * 2. **保头保尾、丢中间**：工作预算超限时，旧实现把最旧的内容整段丢掉——而最旧的
 *    那几行正是任务定义与最初的关键决策。
 * 3. **段摘要指令给出明确取舍**：旧指令只说「preserve 一堆东西」，模型会把大段
 *    工具输出照抄进摘要，同时漏掉「未完成的工作」。
 * 4. **`terminated` 归入暂时性失败**：全库 2737 份会话取证发现这个失败类从未被
 *    覆盖，被误判成「确定性失败」→ 触发 15 分钟冷却，而重试一次通常就能成功。
 *
 * @module dsh-session-enhance/test/compact-quality
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_ARG_VALUE_CHARS,
  DEFAULT_KEEP_RECENT_MESSAGES,
  DEFAULT_TEXT_CHARS,
  DEFAULT_TOOL_CALL_ARG_CHARS,
  DEFAULT_TOOL_RESULT_CHARS,
  clipSummaryText,
  clipText,
  describeShape,
  shapeMessage,
  shapeSummaryInput,
  shapeToolCallArguments,
  shapeToolResultText,
  signalLinesOf,
} from '../lib/compact/shape.mjs';
import {
  HEAD_ANCHOR_RATIO,
  SEGMENT_INSTRUCTION,
  chunkedSummarize,
  formatMessage,
} from '../lib/compact/summarizer.mjs';
import { isTransientUpstreamFailure } from '../lib/compact/overflow.mjs';

// ---------------------------------------------------------------------------
// A. 瘦身：只降采样低密度内容，人写的文本默认不动
// ---------------------------------------------------------------------------

test('1.45.0：默认不裁剪人写的文本（压缩的目的正是留下它们）', () => {
  assert.equal(DEFAULT_TEXT_CHARS, 0, '默认必须是不裁剪');
  const long = 'x'.repeat(50_000);
  assert.equal(clipText(long, DEFAULT_TEXT_CHARS, 'message text'), long);
  // 显式给上限时才裁剪。
  assert.ok(clipText(long, 1_000, 'message text').length < 1_200);
});

test('1.45.0：tool result 保留头尾 + 信号行，中间折叠', () => {
  const body = [
    'starting build',
    ...Array.from({ length: 200 }, (_, index) => `noise line ${index}`),
    'ERROR: cannot find module "foo"',
    '  at src/app.ts:42:13',
    ...Array.from({ length: 200 }, (_, index) => `more noise ${index}`),
    'done',
  ].join('\n');
  const shaped = shapeToolResultText(body, 2_000);
  assert.ok(shaped.length <= 2_600, `实际 ${shaped.length}`);
  assert.match(shaped, /chars of tool output omitted/, '必须标注折叠量');
  assert.match(shaped, /ERROR: cannot find module/, '错误行必须保留');
  assert.match(shaped, /src\/app\.ts:42/, '路径必须保留');
  assert.match(shaped, /starting build/, '头部保留');
  assert.match(shaped, /done/, '尾部保留');
});

test('1.45.0：短内容完全不受影响（瘦身只在超限时生效）', () => {
  assert.equal(shapeToolResultText('ok', DEFAULT_TOOL_RESULT_CHARS), 'ok');
  assert.equal(shapeToolCallArguments('{"command":"ls"}', DEFAULT_TOOL_CALL_ARG_CHARS), '{"command":"ls"}');
  const message = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
  assert.equal(shapeMessage(message).message, message, '未变化时返回同一个对象');
});

test('1.45.0：tool-call arguments 保留短字段、截断长值', () => {
  const args = JSON.stringify({
    file_path: 'E:/dsh-plugins/dsh-session-enhance/lib/compact/host.mjs',
    content: 'y'.repeat(30_000),
    old_string: 'z'.repeat(20_000),
    replace_all: false,
  });
  const shaped = shapeToolCallArguments(args, DEFAULT_TOOL_CALL_ARG_CHARS, DEFAULT_ARG_VALUE_CHARS);
  assert.ok(shaped.length <= DEFAULT_TOOL_CALL_ARG_CHARS + 200, `实际 ${shaped.length}`);
  // 路径与布尔字段原样保留（定位信息不能丢）。
  assert.match(shaped, /host\.mjs/);
  assert.match(shaped, /"replace_all":false/);
  // 长值被截断并标注。
  assert.match(shaped, /chars omitted/);
  // 仍是合法 JSON。
  assert.doesNotThrow(() => JSON.parse(shaped));
});

test('1.45.0：arguments 不是合法 JSON 时退回整串头尾截断', () => {
  const raw = 'not json '.repeat(5_000);
  const shaped = shapeToolCallArguments(raw, 800);
  assert.ok(shaped.length <= 900);
  assert.match(shaped, /omitted/);
});

test('1.45.0：最近 N 条消息不瘦身（当前回合的现场）', () => {
  const messages = Array.from({ length: 10 }, (_, index) => ({
    role: 'tool',
    content: [{ type: 'text', text: `result-${index}-` + 'x'.repeat(20_000) }],
  }));
  const { input, stats } = shapeSummaryInput({ messages }, { keepRecentMessages: DEFAULT_KEEP_RECENT_MESSAGES });
  assert.equal(input.messages.length, 10, '不删消息');
  // 前 4 条被瘦身，后 6 条原样。
  assert.ok(input.messages[0].content[0].text.length < 5_000);
  assert.equal(input.messages[9].content[0].text.length, messages[9].content[0].text.length);
  assert.equal(input.messages[6].content[0].text.length, messages[6].content[0].text.length);
  assert.ok(describeShape(stats).charsRemoved > 0, '被保护之外的消息必须真的被瘦身');
});

test('1.45.0：瘦身不删消息、不删内容块（协议配对必须保持）', () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'thinking' },
        { type: 'tool-call', name: 'write_file', arguments: JSON.stringify({ content: 'q'.repeat(50_000) }) },
      ],
    },
    { role: 'tool', content: [{ type: 'text', text: 'r'.repeat(50_000) }] },
  ];
  const { input } = shapeSummaryInput({ messages }, { keepRecentMessages: 0 });
  assert.equal(input.messages.length, 2);
  assert.equal(input.messages[0].content.length, 2, '块数量不变');
  assert.equal(input.messages[0].content[1].type, 'tool-call');
  assert.equal(input.messages[0].content[1].name, 'write_file', '工具名不变');
  assert.equal(input.messages[1].content[0].type, 'text');
  // tools 原样透传。
  const withTools = shapeSummaryInput({ messages, tools: [{ name: 'x' }] }, { keepRecentMessages: 0 });
  assert.deepEqual(withTools.input.tools, [{ name: 'x' }]);
});

test('1.45.0：阈值写 0 = 关掉该类瘦身（绝不能被钳成「截到 64 字符」）', () => {
  const long = 'x'.repeat(10_000);
  assert.equal(clipText(long, 0), long);
  assert.equal(clipText(long, -1), long);
  assert.equal(clipText(long, Number.NaN), long);
  assert.equal(shapeToolResultText(long, 0), long);
  assert.equal(shapeToolCallArguments(`{"a":"${long}"}`, 0), `{"a":"${long}"}`);
  assert.equal(clipSummaryText(long, 0), long);
});

test('1.45.0：describeShape 汇总砍掉的量', () => {
  const summary = describeShape({ charsBefore: 100_000, charsAfter: 20_000, toolResults: 3, toolCalls: 2 });
  assert.equal(summary.charsRemoved, 80_000);
  assert.equal(summary.tokensRemoved, 20_000);
  assert.equal(summary.toolResults, 3);
  assert.equal(summary.toolCalls, 2);
  // 非法输入不抛。
  assert.equal(describeShape(undefined).charsRemoved, 0);
});

test('1.45.0：signalLinesOf 只挑错误 / 路径 / 待办行', () => {
  const lines = signalLinesOf([
    'plain noise',
    'ERROR: boom',
    'noise again',
    'at E:/foo/bar.ts:12',
    'TODO: finish this',
  ].join('\n'), 1_000);
  assert.ok(lines.some((line) => line.includes('ERROR')));
  assert.ok(lines.some((line) => line.includes('bar.ts')));
  assert.ok(lines.some((line) => line.includes('TODO')));
  assert.ok(!lines.some((line) => line === 'plain noise'));
});

test('1.45.0：formatMessage 对 tool result 与 arguments 降采样', () => {
  const line = formatMessage({
    role: 'tool',
    content: [{ type: 'text', text: 'ERROR: x\n' + 'n'.repeat(30_000) }],
  });
  assert.ok(line.length < 4_000, `实际 ${line.length}`);
  assert.match(line, /ERROR: x/);
});

// ---------------------------------------------------------------------------
// B. 保头保尾：任务定义不能被整段丢掉
// ---------------------------------------------------------------------------

test('1.45.0：工作预算超限时保留开头（任务定义）与结尾，丢中间', async () => {
  const lines = Array.from({ length: 40 }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `LINE-${index}-` + 'x'.repeat(1_000) }],
  }));
  const seen = [];
  const budget = {
    available: 4_000,
    segmentTokens: 1_000,
    mapMaxTokens: 8_192,
    maxSegments: 8,
    maxMapCalls: 32,
    maxSplitDepth: 2,
    singleShotMaxTokens: 250_000,
  };
  await chunkedSummarize({
    input: { messages: lines },
    budget,
    deps: {
      log: () => {},
      isOverflow: () => false,
      mapSegment: async (prompt) => {
        seen.push(prompt);
        return { text: '段摘要' };
      },
      synthesize: async () => ({ summary: [{ type: 'text', text: '总摘要' }] }),
    },
  });
  const joined = seen.join('\n');
  assert.match(joined, /LINE-0-/, '最早的任务定义必须保留');
  assert.match(joined, /LINE-39-/, '最新内容必须保留');
  assert.match(joined, /older line\(s\) omitted/, '省略必须显式标注');
  // 中间确实被丢掉了。
  assert.ok(!joined.includes('LINE-20-'), '中间内容应被丢弃');
});

test('1.45.0：头部锚点占比受 HEAD_ANCHOR_RATIO 约束（不把预算全给开头）', () => {
  assert.ok(HEAD_ANCHOR_RATIO > 0 && HEAD_ANCHOR_RATIO <= 0.3);
});

test('1.45.0：不超预算时行为不变（不产生省略标记、不丢行）', async () => {
  const prompts = [];
  await chunkedSummarize({
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'short' }] }] },
    budget: {
      available: 200_000,
      segmentTokens: 1_000,
      mapMaxTokens: 8_192,
      maxSegments: 8,
      maxMapCalls: 16,
      maxSplitDepth: 2,
      singleShotMaxTokens: 250_000,
    },
    deps: {
      log: () => {},
      isOverflow: () => false,
      mapSegment: async (prompt) => {
        prompts.push(prompt);
        return { text: '段摘要' };
      },
      synthesize: async () => ({ summary: [{ type: 'text', text: '总摘要' }] }),
    },
  });
  assert.ok(prompts.every((prompt) => !prompt.includes('older line(s) omitted')));
});

// ---------------------------------------------------------------------------
// C. 段摘要指令：明确「必须保留」与「必须丢弃」
// ---------------------------------------------------------------------------

test('1.45.0：段摘要指令给出明确取舍（保留未完成工作 / 丢弃工具输出正文）', () => {
  assert.match(SEGMENT_INSTRUCTION, /condensing one segment/, '稳定片段必须保留（E2E mock 靠它分类）');
  assert.match(SEGMENT_INSTRUCTION, /MUST PRESERVE/);
  assert.match(SEGMENT_INSTRUCTION, /MUST DROP/);
  assert.match(SEGMENT_INSTRUCTION, /unfinished|pending/i, '必须点名未完成的工作');
  assert.match(SEGMENT_INSTRUCTION, /tool outputs/i, '必须点名丢弃工具输出正文');
});

test('1.45.0：clipSummaryText 从被折叠的中段捞回信号行', () => {
  const text = [
    'summary head',
    ...Array.from({ length: 100 }, (_, index) => `filler ${index}`),
    'ERROR: the build still fails on host.mjs',
    ...Array.from({ length: 100 }, (_, index) => `more filler ${index}`),
    'summary tail',
  ].join('\n');
  const clipped = clipSummaryText(text, 1_500);
  assert.ok(clipped.length <= 1_800, `实际 ${clipped.length}`);
  assert.match(clipped, /ERROR: the build still fails/, '中段的错误结论必须捞回');
  assert.match(clipped, /summary head/);
  assert.match(clipped, /summary tail/);
});

// ---------------------------------------------------------------------------
// D. terminated：全库取证发现的未覆盖失败类
// ---------------------------------------------------------------------------

test('1.45.0：terminated（连接被断开）按暂时性失败处理——可退避重试', () => {
  assert.equal(isTransientUpstreamFailure(new Error('terminated')), true);
  assert.equal(isTransientUpstreamFailure(new Error('TypeError: terminated')), true);
  assert.equal(isTransientUpstreamFailure(new Error('fetch failed')), true);
});

test('1.45.0：用户主动中止绝不能被误判成可重试', () => {
  assert.equal(isTransientUpstreamFailure(new Error('Request aborted')), false);
  assert.equal(isTransientUpstreamFailure(new Error('the operation was terminated by the user')), false);
  assert.equal(isTransientUpstreamFailure(new Error('cancelled by user')), false);
});

test('1.45.0：确定性失败仍然不重试（超窗 / 认证 / 输出上限）', () => {
  for (const message of [
    'maximum context length is 1048576 tokens',
    '401 Unauthorized',
    'segment summary hit the token cap with no text',
    'summarization produced no text summary content',
  ]) {
    assert.equal(isTransientUpstreamFailure(new Error(message)), false, message);
  }
});

// ---------------------------------------------------------------------------
// E. 递归护栏：Cordis 代理下的重复安装 + 跨 wrapper 的深度护栏
// ---------------------------------------------------------------------------

/** 模拟 Cordis service 代理：每次属性访问都返回新的 Proxy（真实行为）。 */
function cordisLikeService(target) {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      // `createShadowMethod`：函数属性每次读出来都是新的函数 Proxy。
      if (typeof value === 'function') {
        return new Proxy(value, {
          apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg, args),
        });
      }
      return value;
    },
    set(t, prop, value, receiver) {
      return Reflect.set(t, prop, value, receiver);
    },
  });
}

/** 读 journal 里某一类事件。 */
function journalKinds(journalPath, kind) {
  if (!fs.existsSync(journalPath)) return [];
  return fs.readFileSync(journalPath, 'utf8').split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((entry) => entry !== null && entry.kind === kind);
}

const BIG_INPUT = {
  messages: Array.from({ length: 6 }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `m${index}-` + 'x'.repeat(30_000) }],
  })),
};

function makeAgent(sessionId) {
  return {
    options: { provider: 'test', model: 'test-model' },
    session: {
      id: sessionId,
      requestContext: () => ({ contextWindow: 20_000 }),
      requestHeader: () => ({ config: { provider: 'test', model: 'test-model', maxTokens: 0 } }),
      surface: { replaceGeneration: 1 },
    },
    ctx: { get: () => undefined },
  };
}

test('1.45.4：Cordis 代理下重复 ensureSummarizer 只装一次，不再叠 wrapper（真实事故：125 层嵌套分块）', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-se-proxy-'));
  const journalPath = path.join(dir, 'compact-journal.jsonl');

  let officialCalls = 0;
  const base = {
    config: { maxTokens: 1024 },
    summarize: async () => {
      officialCalls += 1;
      return {
        summary: [{ type: 'text', text: 'final summary' }],
        rawOutput: [{ type: 'text', text: 'final summary' }],
        llmStreamCall: true,
        provider: 'test',
        model: 'test-model',
        maxTokens: 1024,
      };
    },
  };
  // 每次访问都是**新代理**（真实 Cordis 行为）——这正是 WeakSet 去重失效的原因。
  const services = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '段摘要' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 0 }), estimateMessage: () => 10 },
    agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? cordisLikeService(base) : services[name]) },
    compaction: cordisLikeService(base),
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  const agent = makeAgent('s-proxy-idempotent');
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => false, logger: ctx.logger, journalPath });
  // 模拟真实频率：pre-step 每一步都装一次（生产事故里攒出 125 层）。
  for (let index = 0; index < 120; index += 1) driver.ensureSummarizer(agent);

  const result = await cordisLikeService(base).summarize(BIG_INPUT, agent, undefined);

  const installs = journalKinds(journalPath, 'summarizer-patched');
  const chunkedStarts = journalKinds(journalPath, 'chunked-start');
  assert.equal(installs.length, 1, `应只安装一次，实际 ${installs.length} 次：${JSON.stringify(installs.map((e) => e.originalName))}`);
  assert.equal(installs[0].originalName, 'summarize', '第一次安装的 original 必须是官方实现');
  assert.equal(chunkedStarts.length, 1, `应只有一次分块，实际 ${chunkedStarts.length} 次（嵌套）`);
  assert.equal(officialCalls, 1, '总摘要只应调用官方一次');
  assert.ok(result !== undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.45.11：Cordis 代理下重复 pre-step 只装一层自动压缩仲裁器，compactIfNeeded 不会栈溢出', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');
  let officialCalls = 0;
  const base = {
    compactIfNeeded: async () => {
      officialCalls += 1;
      return { shadowedSeqs: [1], shadowedTokenCount: 1 };
    },
  };
  const services = {
    agentPresets: {
      serviceFor: (_agent, name) => (name === 'compaction' ? cordisLikeService(base) : services[name]),
    },
    compaction: cordisLikeService(base),
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const agent = makeAgent('s-auto-guard-idempotent');
  const driver = createCompactionDriver({
    ctx,
    readAutoCompact: () => false,
    logger: ctx.logger,
  });

  // 真实频率：agent/pre-step 每一步都调用 guardForAgent，而 Cordis 每次属性访问
  // 都是新的 Proxy。旧实现按 WeakSet(engine) 去重永远不命中，3500 次后调用
  // compactIfNeeded 会沿 wrapper 链递归到 RangeError: Maximum call stack size exceeded。
  for (let index = 0; index < 3_500; index += 1) {
    await driver.onPreStep({ agent, signal: { aborted: true } }, async () => undefined);
  }

  assert.equal(driver.diag().guardedEngines, 1, '同一引擎只能安装一层自动压缩仲裁器');
  const result = await cordisLikeService(base).compactIfNeeded(agent, 'pressure', { aborted: false });
  assert.deepEqual(result, { shadowedSeqs: [1], shadowedTokenCount: 1 });
  assert.equal(officialCalls, 1, '关闭自动压缩时外部 pressure 调用应原样转发到官方一次');
});

test('1.45.11：热载后旧模块实例的自动压缩仲裁器被丢弃并从官方重装', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');
  let officialCalls = 0;
  const engine = Object.create({
    compactIfNeeded: async function official() {
      officialCalls += 1;
      return { shadowedSeqs: [1], shadowedTokenCount: 1 };
    },
  });
  // 模拟上一个模块实例装的仲裁器：有 MARK 标记，但实例令牌是别人的。
  const staleWrapper = async function guardedCompactIfNeeded() {
    throw new Error('stale auto guard wrapper must not be called');
  };
  staleWrapper[Symbol.for('dsh-session-enhance.auto-compaction-guard')] = true;
  staleWrapper[Symbol.for('dsh-session-enhance.auto-compaction-guard-instance')] = { token: 'previous-module' };
  engine.compactIfNeeded = staleWrapper;

  const services = {
    agentPresets: {
      serviceFor: (_agent, name) => (name === 'compaction' ? cordisLikeService(engine) : undefined),
    },
    compaction: cordisLikeService(engine),
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const agent = makeAgent('s-auto-guard-hmr');
  const driver = createCompactionDriver({
    ctx,
    readAutoCompact: () => false,
    logger: ctx.logger,
  });

  await driver.onPreStep({ agent, signal: { aborted: true } }, async () => undefined);
  const result = await cordisLikeService(engine).compactIfNeeded(agent, 'pressure', { aborted: false });
  assert.deepEqual(result, { shadowedSeqs: [1], shadowedTokenCount: 1 });
  assert.equal(officialCalls, 1, '必须回落到官方方法再装一层，不能调用或叠在旧 wrapper 上');
  assert.equal(driver.diag().guardedEngines, 1);
});

test('1.45.4：热载自愈——旧版无标记 wrapper 会被删掉，回落到官方实现重新安装', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-se-heal-'));
  const journalPath = path.join(dir, 'compact-journal.jsonl');

  let officialCalls = 0;
  const official = async () => {
    officialCalls += 1;
    return {
      summary: [{ type: 'text', text: 'final summary' }],
      rawOutput: [{ type: 'text', text: 'final summary' }],
      llmStreamCall: true,
      provider: 'test',
      model: 'test-model',
      maxTokens: 1024,
    };
  };
  // 官方实现放在**原型**上（Cordis 的真实形态：wrapper 是实例 own property）。
  const engine = Object.create({ summarize: official });
  engine.config = { maxTokens: 1024 };
  // 模拟旧版本（≤1.45.3）留在实例上的 wrapper：own property、名字是 patchedSummarize、无标记。
  engine.summarize = async function patchedSummarize() {
    return official();
  };

  const services = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '段摘要' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 0 }), estimateMessage: () => 10 },
    agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? engine : services[name]) },
    compaction: engine,
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  const agent = makeAgent('s-hot-reload-heal');
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => false, logger: ctx.logger, journalPath });
  driver.ensureSummarizer(agent);

  const removed = journalKinds(journalPath, 'summarizer-legacy-wrapper-removed');
  const installs = journalKinds(journalPath, 'summarizer-patched');
  assert.equal(removed.length, 1, '旧 wrapper 必须被识别并删除');
  assert.equal(installs.length, 1, `修复后应只安装一次，实际 ${installs.length}`);
  assert.equal(installs[0].originalName, 'official', '必须从官方实现重新安装，而不是又包一层');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.45.6：HMR 后旧模块实例的 wrapper 链会被整体丢弃，从官方重装', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-se-hmr-'));
  const journalPath = path.join(dir, 'compact-journal.jsonl');

  let officialCalls = 0;
  const official = async () => {
    officialCalls += 1;
    return {
      summary: [{ type: 'text', text: 'final summary' }],
      rawOutput: [{ type: 'text', text: 'final summary' }],
      llmStreamCall: true,
      provider: 'test',
      model: 'test-model',
      maxTokens: 1024,
    };
  };
  const engine = Object.create({ summarize: official });
  engine.config = { maxTokens: 1024 };
  // 模拟「上一个模块实例」装的补丁：有 MARK 标记，但实例令牌是别人的。
  // 关键：它下面还埋着更旧的链（这里用闭包模拟「调用即进入另一层补丁」）。
  const staleWrapper = async function patchedSummarize(input, ag, signal) {
    return official(input, ag, signal);
  };
  staleWrapper[Symbol.for('dsh-session-enhance.chunked-summarizer')] = true;
  staleWrapper[Symbol.for('dsh-session-enhance.chunked-summarizer-instance')] = { token: 'previous-module' };
  engine.summarize = staleWrapper;

  const services = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '段摘要' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 0 }), estimateMessage: () => 10 },
    agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? engine : services[name]) },
    compaction: engine,
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  const agent = makeAgent('s-hmr-rebase');
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => false, logger: ctx.logger, journalPath });
  driver.ensureSummarizer(agent);
  driver.ensureSummarizer(agent);

  const removed = journalKinds(journalPath, 'summarizer-legacy-wrapper-removed');
  const installs = journalKinds(journalPath, 'summarizer-patched');
  assert.equal(removed.length, 1, '旧模块实例的 wrapper 必须被识别并删除');
  assert.equal(removed[0].hadMarker, true, '要能区分「旧实例但带标记」这种情况');
  assert.equal(installs.length, 1, `修复后应只安装一次，实际 ${installs.length}`);
  assert.notEqual(installs[0].originalName, 'patchedSummarize', '不得再包在旧 wrapper 上');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.45.4：跨 wrapper 的深度护栏——摘要的摘要绝不再分块', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-se-depth-'));
  const journalPath = path.join(dir, 'compact-journal.jsonl');

  let officialCalls = 0;
  const official = async () => {
    officialCalls += 1;
    return {
      summary: [{ type: 'text', text: 'final summary' }],
      rawOutput: [{ type: 'text', text: 'final summary' }],
      llmStreamCall: true,
      provider: 'test',
      model: 'test-model',
      maxTokens: 1024,
    };
  };
  const engine1 = { config: { maxTokens: 1024 }, summarize: official };
  const services = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '段摘要' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 0 }), estimateMessage: () => 10 },
    agentPresets: { serviceFor: (_agent, name) => (name === 'compaction' ? engine1 : services[name]) },
    compaction: engine1,
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => { factory(); return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  const agent = makeAgent('s-depth-guard');
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => false, logger: ctx.logger, journalPath });
  driver.ensureSummarizer(agent);

  // 模拟历史遗留的第二层 wrapper：它的 summarize 直接调上一层（没有 1.45.4 的标记）。
  const legacyWrapper = async (input, ag, signal) => engine1.summarize(input, ag, signal);
  const engine2 = { config: { maxTokens: 1024 }, summarize: legacyWrapper };
  driver.patchEngine(engine2);

  const result = await engine2.summarize(BIG_INPUT, agent, undefined);

  const chunkedStarts = journalKinds(journalPath, 'chunked-start');
  const refused = journalKinds(journalPath, 'chunked-nested-refused');
  assert.equal(chunkedStarts.length, 1, `深度护栏应让嵌套那层不再分块，实际 chunked-start=${chunkedStarts.length}`);
  assert.equal(refused.length, 1, '必须记录一次「嵌套分块被拒」的诊断（可观测性）');
  assert.equal(refused[0].depth, 1);
  assert.equal(officialCalls, 1);
  assert.ok(result !== undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.45.0：递归护栏不影响正常单次摘要路径', async () => {
  const { createCompactionDriver } = await import('../lib/compact/host.mjs');
  const services = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: 'x' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 0 }) },
    agentPresets: { serviceFor: () => undefined },
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      factory();
      return () => {};
    },
    logger: { info() {}, warn() {}, debug() {} },
  };
  const agent = {
    options: { provider: 'test', model: 'test-model' },
    session: {
      id: 's-single',
      requestContext: () => ({ contextWindow: 1_000_000 }),
      requestHeader: () => ({ config: { provider: 'test', model: 'test-model', maxTokens: 0 } }),
      surface: { replaceGeneration: 1 },
    },
    ctx: { get: () => undefined },
  };
  let calls = 0;
  const engine = {
    config: { maxTokens: 1024 },
    summarize: async () => {
      calls += 1;
      return { summary: [{ type: 'text', text: 'ok' }], llmStreamCall: true };
    },
  };
  const driver = createCompactionDriver({ ctx, readAutoCompact: () => false, logger: ctx.logger });
  driver.ensureSummarizer(agent);
  const result = await engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'small' }] }] },
    agent,
    undefined,
  );
  assert.equal(calls, 1, '小输入应走官方单次，不进分块');
  assert.equal(result.summary[0].text, 'ok');
});
