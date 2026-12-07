/**
 * 1.41.4：手动压缩超时可配置 / 分块工作量按窗口封顶 / 压缩诊断日志。
 *
 * 现场（session-a112bb06，2026-12-07）：
 * - 会话正文约 3.3M tokens（1M 窗口的 3 倍），面板「压缩」连续 5 次全部在**正好 300 秒**
 *   被 `MANUAL_COMPACT_TIMEOUT_MS` 掐断（`compaction/end.error = "This operation was aborted"`），
 *   每次重来都撞同一堵墙 → 会话永远卡在 400 超窗；
 * - 同期 17 次 `CONTEXT_WINDOW_EXCEEDED` 重试里 L3 一次都没触发，而宿主日志不落盘，
 *   事后无法判断卡在哪一步。
 *
 * @module dsh-session-enhance/test/compact-timeout-journal
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_MANUAL_COMPACT_TIMEOUT_MS,
  MIN_MANUAL_COMPACT_TIMEOUT_MS,
  MANUAL_COMPACT_TIMEOUT_MS,
  createContextHandler,
} from '../lib/context/host.mjs';
import {
  COMPACT_JOURNAL_MAX_BYTES,
  createCompactionDriver,
  defaultCompactJournalPath,
  describeEngineCandidates,
} from '../lib/compact/host.mjs';
import { chunkedSummarize } from '../lib/compact/summarizer.mjs';

/** 造一批消息：每行 `chars` 个字符。 */
function messages(count, chars) {
  return Array.from({ length: count }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `L${index}:${'x'.repeat(chars)}` }],
  }));
}

/** 最小 mock 上下文。 */
function makeCtx(services = {}) {
  return {
    get: (name) => services[name],
    on: () => () => {},
    effect: (factory) => {
      const dispose = factory();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    logger: { info() {}, warn() {}, debug() {} },
  };
}

/** 临时目录（测试结束删除）。 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-se-journal-'));
}

// ---------------------------------------------------------------------------
// 手动压缩超时：默认值、可配置、钳制
// ---------------------------------------------------------------------------

test('1.41.4：手动压缩默认超时从 5 分钟放宽到 30 分钟', () => {
  assert.equal(MANUAL_COMPACT_TIMEOUT_MS, 1_800_000);
  assert.ok(MIN_MANUAL_COMPACT_TIMEOUT_MS < MANUAL_COMPACT_TIMEOUT_MS);
  assert.ok(MAX_MANUAL_COMPACT_TIMEOUT_MS > MANUAL_COMPACT_TIMEOUT_MS);
});

test('1.41.4：diag 的 timeoutMs 读配置并钳制到 [60s, 2h]', async () => {
  const handlerWith = (readTimeoutMs) =>
    createContextHandler({ ctx: makeCtx(), readTimeoutMs });

  assert.equal((await handlerWith(() => 900_000)('diag', {})).value.timeoutMs, 900_000);
  assert.equal((await handlerWith(() => 1)('diag', {})).value.timeoutMs, MIN_MANUAL_COMPACT_TIMEOUT_MS);
  assert.equal(
    (await handlerWith(() => Number.MAX_SAFE_INTEGER)('diag', {})).value.timeoutMs,
    MAX_MANUAL_COMPACT_TIMEOUT_MS,
  );
  // 非法/缺失/抛错 → 回落默认值。
  assert.equal((await handlerWith(() => 'nope')('diag', {})).value.timeoutMs, MANUAL_COMPACT_TIMEOUT_MS);
  assert.equal((await handlerWith(undefined)('diag', {})).value.timeoutMs, MANUAL_COMPACT_TIMEOUT_MS);
  assert.equal(
    (await handlerWith(() => {
      throw new Error('boom');
    })('diag', {})).value.timeoutMs,
    MANUAL_COMPACT_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// 分块摘要：工作量按有效窗口封顶
// ---------------------------------------------------------------------------

test('1.41.4：3 倍窗口的输入按 available 封顶（段数不再随 maxSegments 膨胀）', async () => {
  const prompts = [];
  const budget = {
    available: 3_000, // 有效窗口 ≈ 3,000 tokens → 工作预算 3,000 tokens（12,000 chars）
    segmentTokens: 1_000, // 4,000 chars/段
    mapMaxTokens: 8_192,
    maxSegments: 8, // 旧算法允许 8 段 = 32,000 chars
    maxMapCalls: 16,
    maxSplitDepth: 2,
    singleShotMaxTokens: 250_000,
  };
  await chunkedSummarize({
    input: { messages: messages(40, 1_000) }, // 40,000 chars ≈ 10,000 tokens（3.3 倍 available）
    budget,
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
  const segmentCalls = prompts.filter((text) => text.includes('condensing one segment')).length;
  // available / segmentTokens = 3 段；按行装箱会浪费一部分余量，实际 4 段。
  // 旧算法（不按 available 封顶）会保留全部 40 行 → 8 段，所以 ≤4 就证明封顶生效。
  assert.ok(segmentCalls <= 4, `段调用数应被 available 封顶，实际 ${segmentCalls}`);
  assert.ok(segmentCalls >= 1);
  // 被丢弃的最旧内容必须有显式省略标记进入 checkpoint（不能假装摘要覆盖了它）。
  assert.equal(
    prompts.some((text) => text.includes('older line(s) omitted')),
    true,
    '应出现省略标记',
  );
});

test('1.41.4：available 缺失/非法/≤0 时退回旧上限（不误伤正常输入）', async () => {
  for (const available of [undefined, 0, -5, Number.NaN, 'nope']) {
    const prompts = [];
    const budget = {
      ...(available === undefined ? {} : { available }),
      segmentTokens: 1_000,
      mapMaxTokens: 8_192,
      maxSegments: 4,
      maxMapCalls: 16,
      maxSplitDepth: 2,
      singleShotMaxTokens: 250_000,
    };
    await chunkedSummarize({
      input: { messages: messages(2, 100) },
      budget,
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
    assert.ok(prompts.length >= 1, `available=${String(available)} 不应退化成零段`);
    assert.ok(prompts.every((prompt) => !prompt.includes('older line(s) omitted')));
  }
});

// ---------------------------------------------------------------------------
// 压缩诊断日志
// ---------------------------------------------------------------------------

test('1.41.4：journal 记录 attach / 手动超时 / 手动生命周期，路径可按 DSH_HOME 定位', () => {
  const dir = tempDir();
  const journalPath = path.join(dir, 'compact-journal.jsonl');
  const ctx = makeCtx();
  const driver = createCompactionDriver({
    ctx,
    readAutoCompact: () => true,
    readTierRatios: () => ({ pruneRatio: 0.6, compactRatio: 0.8 }),
    logger: ctx.logger,
    journalPath,
  });
  driver.attach();
  driver.noteManual({ sessionId: 'session-x', outcome: 'start', timeoutMs: 1_800_000 });
  driver.noteManual({ sessionId: 'session-x', outcome: 'timeout', elapsedMs: 1_800_001, timeoutMs: 1_800_000 });
  const lines = fs
    .readFileSync(journalPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(lines[0].kind, 'attach');
  assert.equal(lines.some((entry) => entry.kind === 'manual-start'), true);
  const timedOut = lines.find((entry) => entry.kind === 'manual-timeout' && entry.elapsedMs);
  assert.ok(timedOut, '超时事件应带实际耗时');
  assert.equal(driver.diag().journalPath, journalPath);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.41.4：engineFor 失败时能列出三条解析路径各自的结果（定位 preset 隔离组）', () => {
  // 三条路径都拿不到：preset 服务不存在、agent.ctx 没有 compaction、Host 也没有。
  const agent = { session: { id: 's1' }, ctx: { get: () => undefined } };
  const entries = describeEngineCandidates(makeCtx(), agent);
  const byPath = Object.fromEntries(entries.map((entry) => [entry.path, entry]));
  assert.equal(byPath['agentPresets.serviceFor'].found, false);
  assert.equal(byPath['agent.ctx.get'].found, false);
  assert.equal(byPath['host ctx.get'].found, false);
  assert.equal(byPath.hasAgentPresets.found, false);

  // 只有 host 平面能拿到时，三路描述应如实反映。
  const engine = { compactIfNeeded: () => {} };
  const hostOnly = describeEngineCandidates(makeCtx({ compaction: engine }), agent);
  const hostEntry = hostOnly.find((entry) => entry.path === 'host ctx.get');
  assert.equal(hostEntry.found, true);
});

test('1.41.4：journal 禁用/不可写时不影响压缩（diag 里路径为 null）', () => {
  const ctx = makeCtx();
  const disabled = createCompactionDriver({
    ctx,
    readAutoCompact: () => false,
    readTierRatios: () => ({}),
    logger: ctx.logger,
    journalPath: null,
  });
  disabled.attach();
  disabled.noteManual({ sessionId: 'x', outcome: 'timeout' });
  assert.equal(disabled.diag().journalPath, null);
  assert.doesNotThrow(() => disabled.noteManual({ sessionId: 'x', outcome: 'failed', code: 'X' }));
});

test('1.41.4：日志超过上限会轮转，不会无限增长', () => {
  const dir = tempDir();
  const journalPath = path.join(dir, 'compact-journal.jsonl');
  const ctx = makeCtx();
  const driver = createCompactionDriver({
    ctx,
    readAutoCompact: () => true,
    readTierRatios: () => ({}),
    logger: ctx.logger,
    journalPath,
  });
  driver.attach();
  // 造一个超过上限的文件，下一次写入应把它轮转为 .1。
  fs.writeFileSync(journalPath, 'x'.repeat(COMPACT_JOURNAL_MAX_BYTES + 10));
  driver.noteManual({ sessionId: 'rotate', outcome: 'timeout', timeoutMs: 1_800_000 });
  assert.equal(fs.existsSync(`${journalPath}.1`), true, '应生成 .1 轮转文件');
  assert.ok(fs.statSync(journalPath).size < COMPACT_JOURNAL_MAX_BYTES);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.41.4：默认日志路径落在 DSH_HOME 下（沙箱/测试不污染真实目录）', () => {
  const previous = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = path.join(os.tmpdir(), 'dsh-home-probe');
    const resolved = defaultCompactJournalPath();
    assert.equal(
      resolved,
      path.join(process.env.DSH_HOME, 'dsh-session-enhance', 'compact-journal.jsonl'),
    );
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});
