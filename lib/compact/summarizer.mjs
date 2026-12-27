/**
 * 分块摘要（map-reduce summary）：压缩请求自身也超窗时的兜底。
 *
 * ## 它解决什么
 *
 * 官方 `compaction-basic` 的摘要请求是「把被压缩范围**整段重放**一遍 + 压缩指令」，
 * 它刻意复用同一前缀以命中提供方缓存。但当会话本身已经贴着/超过窗口时，这个请求
 * **按构造必然再次超窗**——真实事故（问题见 `lib/compact/host.mjs` 头注释）：
 *
 * ```text
 * 400 ... this model's maximum context length is 1048576 tokens,
 *         but the prompt contains 1048988 input tokens ...
 * ```
 *
 * 此时「先剪枝」也救不了：工具结果通常早已被剪过（本工作区实测 457 条工具结果
 * 全部低于 8K 剪枝阈值，剪枝可释放 0 字符），剩余的大头是 assistant/user 对话文本。
 *
 * ## 做法
 *
 * 单次全量摘要失败（或预算预判它一定失败）时，把被压缩的消息转成纯文本 transcript，
 * 按预算切段 → 逐段摘要（小 `maxTokens`、无工具 schema、无 toolHistory）→ 汇总，
 * 最后把「系统提示 + 段摘要」交给**官方原 summarizer** 做一次结构化总摘要，
 * 这样落盘的 checkpoint 仍是官方格式与旁注惯例，整个压缩仍是**一个事务**。
 *
 * 为什么不按「消息」切段：压缩输入里 assistant 的 tool-call 与后续 tool result 必须
 * 配对，按消息切会把一对切开、被提供方拒绝；转成文本 transcript 后不存在协议配对问题。
 *
 * ## 「再遇到同类错误」怎么办
 *
 * 估算（4 字符/token）在中文/JSON 上并不精确，所以段也可能超窗：
 *
 * 1. 段内再超限 → 把该段文本二分重试（深度上限，见 `DEFAULT_MAX_SPLIT_DEPTH`）；
 * 2. 单行（单条消息）就超预算 → 头尾截断（只影响本次摘要输入，不改会话）；
 * 3. 总调用次数超上限 → 抛错失败（**绝不**写半截摘要），与今天的行为一致。
 *
 * @module dsh-session-enhance/lib/compact/summarizer
 */

import {
  DEFAULT_ARG_VALUE_CHARS,
  DEFAULT_TEXT_CHARS,
  DEFAULT_TOOL_CALL_ARG_CHARS,
  DEFAULT_TOOL_RESULT_CHARS,
  clipSummaryText,
  clipText,
  shapeToolCallArguments,
  shapeToolResultText,
} from './shape.mjs';

/** 每段占「可用输入预算」的比例（留一半余量给估算误差与输出预留）。 */
export const DEFAULT_SEGMENT_RATIO = 0.5;

/** 单段 token 下限：低于它分块没有意义。 */
export const DEFAULT_MIN_SEGMENT_TOKENS = 2_048;

/** 单段 token 上限：单次请求过大时提供方延迟/计费都难看，也更容易触发上游/客户端的极端路径。 */
export const DEFAULT_MAX_SEGMENT_TOKENS = 120_000;

/**
 * 「单次全量摘要」的输入上限：超过它就不再尝试官方单次，直接分块。
 *
 * 真实事故：会话 surface 约 1.4K 节点 / 2.1M 字符时，官方单次摘要路径抛
 * `RangeError: Maximum call stack size exceeded`（4.3s、没有 compaction/summary），
 * 而同一份输入走分块摘要是正常的。单次请求越大，踩到这类极端路径的概率越高，
 * 因此给它一个上限。
 *
 * 1.43.0：**从「固定 250K」改成「按窗口取比例」，让单次摘要成为常态、分块降为兜底**
 * （对齐 Claude Code 的「一次摘要」形态）。理由：
 * 1. 官方单次摘要刻意复用同一前缀，能命中提供方缓存；分块会把整段历史重新计费多次；
 * 2. 分块是「段摘要单点失败」的来源（现场 `segment summary hit the token cap`）；
 * 3. 1.42.0 起栈溢出/超窗都按可回退处理，单次失败能安全退到分块，敢放大。
 *
 * 仍保留 250K 作为下限：小窗口（< 500K）下不因比例把上限压到没有意义。
 */
export const DEFAULT_SINGLE_SHOT_MAX_TOKENS = 250_000;

/**
 * 单次摘要输入上限的窗口比例（1.43.0）：1M 窗口下 ≈ 800K tokens。
 *
 * 取值依据：DSH 0.4.0-rc.1 官方 `compaction-basic` 默认 `thresholdRatio: 0.9`、
 * `headroomTokens: 32768`、`retainTail: false`（默认把近期对话引用成 checkpoint 文本，
 * 偏 `quoteRatio 0.16` / `quoteTokens 32768`），阈值是 `floor(min(W×0.9, W−32768))`；
 * 被压范围通常仍受阈值约束，再乘保守估算系数 1.25 后取窗口的 0.8 作为单次优先上限，
 * 让大会话优先走官方缓存友好的单次路径，只有超过它才分块。该值只是插件启发式，
 * 不是官方阈值公式的一部分。
 */
export const DEFAULT_SINGLE_SHOT_WINDOW_RATIO = 0.8;

/** 每段摘要的输出上限（推理模型的 reasoning 也计入该上限，故不能太小）。 */
export const DEFAULT_MAP_MAX_TOKENS = 8_192;

/**
 * 段摘要输出上限的重试天花板。
 *
 * 1.42.0：现场（session-9c876ab3）分段摘要继承会话 `reasoningEffort: "max"` 时，
 * 8192 的输出上限会被 reasoning 吃满、正文为空 → 整次压缩失败。第一次尝试给
 * {@link DEFAULT_MAP_MAX_TOKENS}，失败后允许放大到这个上限再试一次。
 */
export const DEFAULT_MAP_MAX_TOKENS_CAP = 32_768;

/** 压缩指令本身预留的 token（官方指令约 1.2K tokens，留 2K 余量）。 */
export const DEFAULT_INSTRUCTION_RESERVE_TOKENS = 2_048;

/** 最多分成多少段（防止一次压缩变成几十次模型调用）。 */
export const DEFAULT_MAX_SEGMENTS = 32;

/** 一次压缩里 map/reduce 模型调用的总上限（含二分重试）。 */
export const DEFAULT_MAX_MAP_CALLS = 48;

/** 段内二分的最大深度（2^6 = 单段最细切到 1/64）。 */
export const DEFAULT_MAX_SPLIT_DEPTH = 6;

/** 交给「总摘要」的每段摘要字符上限（避免 reduce 阶段自己又过大）。 */
export const MAX_PARTIAL_CHARS = 6_000;

/**
 * 工作预算超限时，**头部锚点**（任务定义与最初的关键决策）最多占多少比例（1.45.0）。
 *
 * 取 0.15：任务定义通常只有开头几条消息，却决定后续所有回合的约束；给它们
 * 一小块固定预算，比「整段丢最旧」划算得多。剩下的预算全部给最新内容。
 */
export const HEAD_ANCHOR_RATIO = 0.15;

/** 估算字符/token 比（官方 tokenMeter 的定点启发式同值）。 */
const CHARS_PER_TOKEN = 4;

/**
 * 段摘要指令。
 *
 * 第一行里的 `condensing one segment` 是稳定片段：本地 E2E 的 mock provider
 * （`test/e2e/mock-anthropic-server.mjs`）靠它区分「分块请求」与「官方全量压缩请求」。
 *
 * 1.45.0 改动：指令从「泛泛地保留一堆东西」改成**明确的取舍**——
 * 旧版只说「preserve: …」，模型会把大段工具输出也照抄进摘要（无关内容保留），
 * 同时把「未完成的工作 / 下一步」这类真正决定后续回合的内容漏掉（关键上下文丢失）。
 * 现在显式给出 **必须保留**（意图、决策与理由、定位信息、未完成工作）与
 * **必须丢弃**（工具输出的中间过程、已解决的重试、重复内容）两张清单。
 */
export const SEGMENT_INSTRUCTION = [
  'You are condensing one segment of a longer engineering conversation.',
  'The transcript below is a plain-text rendering of consecutive messages (user, assistant, tool calls, tool results).',
  'Write a terse bullet summary in English.',
  'MUST PRESERVE, in this order of priority:',
  '1. what the user asked for, including every explicit constraint, correction and change of direction;',
  '2. decisions that were made and the reason each was made;',
  '3. anything still unfinished: pending tasks, open questions, the next step, known blockers;',
  '4. exact file paths, commands, identifiers, error strings and numeric values needed to continue.',
  'MUST DROP: the body of tool outputs (logs, file dumps, search hits, diffs), intermediate retries that already',
  'resolved, repeated or superseded content, and anything the later messages contradict.',
  'Never invent facts and never state that something was verified unless the transcript shows it.',
  'Do not mention this summarization request or that the conversation was compacted.',
  'Output summary text only; do not call any tool or ask questions.',
].join('\n');

/**
 * 统计一组内容块里 model-visible 的字符数（text / tool-call 参数）。
 *
 * @param {any} content - `Message.content`。
 * @returns {number} 字符数。
 */
export function contentChars(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content.length : 0;
  let chars = 0;
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (typeof block.text === 'string') chars += block.text.length;
    else if (typeof block.arguments === 'string') chars += block.arguments.length;
  }
  return chars;
}

/**
 * 把一条消息渲染成 transcript 的一行（保留角色与工具调用的语义标记）。
 *
 * 1.45.0：渲染时按角色降采样（见 `lib/compact/shape.mjs`）——
 * tool result 正文与 tool-call `arguments` 是压缩输入里体积最大、信息密度最低的两类内容，
 * 原样进入 transcript 会挤掉真正承载意图的对话文本。短内容完全不受影响。
 *
 * @param {any} message - 消息（`Message` / 已派生消息）。
 * @returns {string} 一行文本；空消息返回空串。
 */
export function formatMessage(message) {
  if (message === null || typeof message !== 'object') return '';
  const content = Array.isArray(message.content) ? message.content : [];
  const role = typeof message.role === 'string' ? message.role : 'unknown';
  const pieces = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      pieces.push(role === 'tool'
        ? shapeToolResultText(block.text, DEFAULT_TOOL_RESULT_CHARS)
        : clipText(block.text, DEFAULT_TEXT_CHARS, 'message text'));
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      const args = typeof block.arguments === 'string'
        ? shapeToolCallArguments(block.arguments, DEFAULT_TOOL_CALL_ARG_CHARS, DEFAULT_ARG_VALUE_CHARS)
        : '';
      pieces.push(`[tool-call ${block.name}] ${args}`);
    } else if (block.type === 'image') pieces.push('[image omitted]');
  }
  const text = pieces.join('\n').trim();
  if (text === '') return '';
  const label = role === 'tool' ? 'tool result' : role;
  return `[${label}]\n${text}`;
}

/**
 * 把消息列表转成 transcript 行。
 *
 * @param {readonly any[]} messages - 消息列表（不含 system 头，由调用方剥离）。
 * @returns {{ lines: string[], chars: number }} 行与总字符数。
 */
export function formatTranscript(messages) {
  const lines = [];
  let chars = 0;
  for (const message of messages) {
    const line = formatMessage(message);
    if (line === '') continue;
    lines.push(line);
    chars += line.length;
  }
  return { lines, chars };
}

/**
 * 目标字符数下把行装进若干段（超长单行先截断，避免必然超窗）。
 *
 * @param {string[]} lines - transcript 行。
 * @param {number} maxChars - 单段字符上限。
 * @returns {string[]} 每段文本（保持顺序，段内以换行连接）。
 */
export function planSegments(lines, maxChars) {
  const limit = Math.max(256, Math.floor(maxChars));
  const segments = [];
  let current = [];
  let currentChars = 0;
  const flush = () => {
    if (current.length === 0) return;
    segments.push(current.join('\n\n'));
    current = [];
    currentChars = 0;
  };
  for (const raw of lines) {
    const line = raw.length > limit ? truncateText(raw, limit) : raw;
    const cost = line.length + (current.length === 0 ? 0 : 2);
    if (current.length > 0 && currentChars + cost > limit) flush();
    current.push(line);
    currentChars += cost;
  }
  flush();
  return segments;
}

/**
 * 头尾截断一行/一段文本（保留开头与结尾，中间用标记替换）。
 *
 * @param {string} text - 原文。
 * @param {number} maxChars - 目标字符上限（至少 128）。
 * @returns {string} 截断后的文本。
 */
export function truncateText(text, maxChars) {
  const limit = Math.max(128, Math.floor(maxChars));
  if (typeof text !== 'string' || text.length <= limit) return typeof text === 'string' ? text : '';
  const headChars = Math.max(64, Math.floor(limit * 0.62));
  const tailChars = Math.max(32, Math.floor(limit * 0.28));
  const removed = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n…[${removed} chars truncated for summarization]…\n${text.slice(text.length - tailChars)}`;
}

/**
 * 把一段文本对半切开（优先在换行处切，保证两半都非空）。
 *
 * @param {string} text - 原文。
 * @returns {[string, string]} 左右两半；无法切分时第二项为空串。
 */
export function splitText(text) {
  if (typeof text !== 'string' || text.length < 2) return [text ?? '', ''];
  const middle = Math.floor(text.length / 2);
  let cut = text.lastIndexOf('\n', middle);
  if (cut < Math.floor(text.length * 0.2)) cut = text.indexOf('\n', middle);
  if (cut <= 0 || cut >= text.length - 1) cut = middle;
  const head = text.slice(0, cut).trimEnd();
  const tail = text.slice(cut).trimStart();
  if (head === '' || tail === '') return [text, ''];
  return [head, tail];
}

/**
 * 组装一段的请求文本（指令 + 带序号的 transcript）。
 *
 * @param {string} text - 段文本。
 * @param {{ index?: number, total?: number, truncated?: boolean }} meta - 段元信息。
 * @returns {string} 请求文本。
 */
export function segmentPrompt(text, meta = {}) {
  const index = typeof meta.index === 'number' ? meta.index : 1;
  const total = typeof meta.total === 'number' ? meta.total : 1;
  const note = meta.truncated === true ? ' This part was truncated to fit the window.' : '';
  // 1.32.0：指挥链分层要点（来自 commanderCompaction 服务）——每一段都要朝同一个方向收敛，
  // 否则段摘要各写各的，总摘要只能再从里面挑，层级关注点就丢了。
  const focus = typeof meta.focus === 'string' && meta.focus.trim() !== ''
    ? `\n\nKeep in mind for this conversation layer: ${meta.focus.trim()}`
    : '';
  return `${SEGMENT_INSTRUCTION}${focus}\n\n<segment index="${index}" of="${total}">${note}\n${text}\n</segment>`;
}

/**
 * 用注入的逐消息估算器估算消息列表 token（失败时退回字符启发式）。
 *
 * @param {readonly any[]} messages - 消息列表。
 * @param {(message: any) => number} [estimateMessage] - 逐消息估算器（官方 tokenMeter）。
 * @returns {number} token 估算。
 */
export function estimateMessagesTokens(messages, estimateMessage) {
  let total = 0;
  for (const message of messages ?? []) {
    let tokens;
    if (typeof estimateMessage === 'function') {
      try {
        const measured = estimateMessage(message);
        if (typeof measured === 'number' && Number.isFinite(measured) && measured >= 0) tokens = measured;
      } catch {
        // 退回字符启发式。
      }
    }
    if (tokens === undefined) {
      const chars = contentChars(message?.content) + 8;
      tokens = Math.ceil(chars / CHARS_PER_TOKEN);
    }
    total += tokens;
  }
  return total;
}

/**
 * 估算工具 schema 的 token（摘要请求会把工具定义一起发出去）。
 *
 * @param {readonly any[] | undefined} tools - 工具 schema 列表。
 * @returns {number} token 估算。
 */
export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  try {
    return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN);
  } catch {
    return 0;
  }
}

/**
 * 估算一次摘要输入的总 token（消息 + 工具 + 指令）。
 *
 * @param {{ messages: readonly any[], tools?: readonly any[] }} input - 摘要输入。
 * @param {(message: any) => number} [estimateMessage] - 逐消息估算器。
 * @returns {number} token 估算。
 */
/**
 * 估算结果的安全系数（1.33.0）。
 *
 * 为什么需要：逐消息估算器在**中文 / JSON / 代码**上会低估（4 字符/token 的定点启发式对
 * UTF-8 中文尤其不准，实际可能到 1.5~2 字符/token）。低估的后果不是"少算一点"——
 * 而是"预判认为能单次摘要、真正发出时超窗"，白烧一次请求并触发 400。
 *
 * 所以预判一律乘这个系数：临界案例被**主动**推去分块，而不是赌它能过。
 */
export const ESTIMATE_SAFETY_FACTOR = 1.25;

/**
 * 摘要输入估算 + 安全系数。
 *
 * @param {{ messages?: readonly any[], tools?: readonly any[] }} input - 输入。
 * @param {(message: any) => number} [estimateMessage] - 逐消息估算器。
 * @returns {number} 保守估算的 token 数。
 */
export function estimateSummaryInputTokensSafe(input, estimateMessage) {
  const base = estimateSummaryInputTokens(input, estimateMessage);
  return Math.ceil(Math.max(0, base) * ESTIMATE_SAFETY_FACTOR);
}

/**
 * 预判「这次摘要能否走官方单次路径」。
 *
 * 判据：保守估算 ≤ min(可用预算, 单次上限) 才走单次；否则直接分块。
 * 这是 1.33.0 的核心逻辑改动——**不靠提前触发压缩**来规避超窗，而是让每次摘要请求
 * 自己保证在窗口内。
 *
 * @param {{ estimated?: number, available?: number, singleShotMaxTokens?: number }} input - 参数。
 * @returns {{ singleShot: boolean, reason: string }} 结论与原因（写日志用）。
 */
export function decideSummaryPath({ estimated, available, singleShotMaxTokens } = {}) {
  const budget = Number(available);
  if (!Number.isFinite(budget) || budget <= 0) return { singleShot: true, reason: 'no-budget' };
  const cap = Math.min(budget, Number.isFinite(Number(singleShotMaxTokens)) ? Number(singleShotMaxTokens) : budget);
  const size = Number(estimated);
  if (!Number.isFinite(size)) return { singleShot: true, reason: 'unmeasured' };
  if (size <= cap) return { singleShot: true, reason: 'fits' };
  return { singleShot: false, reason: `${size}>cap:${cap}` };
}

export function estimateSummaryInputTokens(input, estimateMessage) {
  return estimateMessagesTokens(input?.messages, estimateMessage)
    + estimateToolsTokens(input?.tools)
    + DEFAULT_INSTRUCTION_RESERVE_TOKENS;
}

/**
 * 由窗口、摘要输出上限与工具体量算出分块预算。
 *
 * @param {{
 *   contextWindow?: unknown,
 *   summaryMaxTokens?: unknown,
 *   toolsTokens?: unknown,
 *   mapMaxTokens?: unknown,
 * }} input - 原始参数。
 * @returns {{ available: number, segmentTokens: number, mapMaxTokens: number, mapMaxTokensCap: number, maxSegments: number, maxMapCalls: number, maxSplitDepth: number, singleShotMaxTokens: number } | undefined} 预算；不可分块时 undefined。
 */
export function resolveChunkBudget(input = {}) {
  const window = Number(input.contextWindow);
  const summaryMaxTokens = Number(input.summaryMaxTokens);
  const toolsTokens = Number(input.toolsTokens);
  if (!Number.isFinite(window) || window <= 0) return undefined;
  const reserve = Number.isFinite(summaryMaxTokens) && summaryMaxTokens > 0 ? summaryMaxTokens : 0;
  const tools = Number.isFinite(toolsTokens) && toolsTokens > 0 ? toolsTokens : 0;
  const available = Math.floor(window) - reserve - tools - DEFAULT_INSTRUCTION_RESERVE_TOKENS;
  if (available < DEFAULT_MIN_SEGMENT_TOKENS * 2) return undefined;
  const segmentTokens = Math.max(
    DEFAULT_MIN_SEGMENT_TOKENS,
    Math.min(DEFAULT_MAX_SEGMENT_TOKENS, Math.floor(available * DEFAULT_SEGMENT_RATIO)),
  );
  // 1.42.0：段摘要的输出上限可被调用方覆盖（默认 8192，重试上限 32768）。
  const requestedMapTokens = Number(input.mapMaxTokens);
  const mapMaxTokens = Number.isFinite(requestedMapTokens) && requestedMapTokens > 0
    ? Math.max(1_024, Math.floor(requestedMapTokens))
    : DEFAULT_MAP_MAX_TOKENS;
  // 1.43.0：单次摘要上限 = min(available, max(250K, 窗口 × 0.8))——大会话优先单次
  //（缓存复用、少一个单点失败面），只有超过「窗口比例 / 可用预算」才分块。
  // `decideSummaryPath` 还会再与 `available` 取小（这里先夹一次，便于日志/诊断读真实上限）。
  const singleShotMaxTokens = Math.min(
    available,
    Math.max(DEFAULT_SINGLE_SHOT_MAX_TOKENS, Math.floor(window * DEFAULT_SINGLE_SHOT_WINDOW_RATIO)),
  );
  return {
    available,
    segmentTokens,
    mapMaxTokens,
    mapMaxTokensCap: Math.max(mapMaxTokens, DEFAULT_MAP_MAX_TOKENS_CAP),
    maxSegments: DEFAULT_MAX_SEGMENTS,
    maxMapCalls: DEFAULT_MAX_MAP_CALLS,
    maxSplitDepth: DEFAULT_MAX_SPLIT_DEPTH,
    singleShotMaxTokens,
  };
}

/**
 * 构造一条「由纯文本组成」的 user 消息（不携带任何 id/source，不落库）。
 *
 * @param {string} text - 文本。
 * @returns {{ role: 'user', content: Array<{ type: 'text', text: string }> }} 消息。
 */
function plainUserMessage(text) {
  return { role: 'user', content: [{ type: 'text', text }] };
}

/**
 * 执行一次分块摘要。
 *
 * @param {{
 *   input: { messages: readonly any[], tools?: readonly any[] },
 *   agent: any,
 *   signal?: AbortSignal,
 *   budget: { available: number, segmentTokens: number, mapMaxTokens: number, maxSegments: number, maxMapCalls: number, maxSplitDepth: number },
 *   deps: {
 *     mapSegment: (prompt: string, meta: { index: number, total: number, truncated?: boolean }, signal?: AbortSignal) => Promise<{ text: string }>,
 *     synthesize: (input: { messages: readonly any[], tools?: readonly any[] }, signal?: AbortSignal) => Promise<any>,
 *     isOverflow: (error: unknown) => boolean,
 *     isRecoverable?: (error: unknown) => boolean,
 *     log?: (level: 'debug'|'info'|'warn', message: string) => void,
 *   },
 * }} options - 依赖与输入。
 * @returns {Promise<any>} 官方 `SummaryResult`（去掉 `llmStreamCall` 标记：结果由多次调用合成）。
 */
export async function chunkedSummarize({ input, agent, signal, budget, deps, focus: focusInput }) {
  const log = typeof deps?.log === 'function' ? deps.log : () => {};
  // 1.32.0：指挥链层级要点（指挥官/小组长/子智能体各要保留什么），由 host 从
  // commanderCompaction 服务取来后传入；为空时行为与之前完全一致。
  const focus = typeof focusInput === 'string' ? focusInput.trim() : '';
  const isOverflow = typeof deps?.isOverflow === 'function' ? deps.isOverflow : () => false;
  // 1.42.0：可回退失败（超窗 / JS 栈溢出 / 输出上限截断）都允许「换更小的输入再试」。
  // 只把超窗当可恢复会把栈溢出与 max-tokens 变成终局失败——真实现场里这两类都能靠
  // 二分/截断/去掉 system 头恢复（见 lib/compact/host.mjs 的 mapSummarySegment）。
  const isRecoverable = typeof deps?.isRecoverable === 'function' ? deps.isRecoverable : isOverflow;
  const throwIfAborted = () => {
    if (signal?.aborted === true) throw abortError();
  };
  const counters = { calls: 0 };
  const countCall = () => {
    counters.calls += 1;
    if (counters.calls > budget.maxMapCalls) {
      throw new Error(
        `chunked compaction aborted: exceeded ${budget.maxMapCalls} map calls (${counters.calls})`,
      );
    }
  };

  throwIfAborted();
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const systemMessages = messages.filter((message) => message?.role === 'system');
  const restMessages = messages.filter((message) => message?.role !== 'system');
  const transcript = formatTranscript(restMessages);
  if (transcript.lines.length === 0) {
    // 没有可摘要的正文（只有 system 头）：交给官方摘要，失败就失败。
    log('warn', '[dsh-session-enhance/compact] chunked summary found no non-system messages');
    return deps.synthesize({ messages }, signal);
  }
  let maxChars = Math.max(256, budget.segmentTokens * CHARS_PER_TOKEN);
  let segments = planSegments(transcript.lines, maxChars);
  // 1.31.0：**总工作量硬上限**（保新弃旧）。
  //
  // 真实事故（会话 8ec2b056，窗口 1,048,576）：会话历史远超窗口，分块摘要于是要跑
  // 十几到几十次模型调用（每段一次、段内还会二分重试），累计几十分钟——客户端等不到结果，
  // 用户看到的就是 `manual compaction timed out`。
  //
  // 压缩的目标是"把上下文降到阈值以下"，不是"逐字读完每一行历史"。所以当输入超过
  // `maxSegments × segmentTokens` 时，从**最旧**的一端整段丢弃（保留最近内容与一条
  // 省略标记），让调用次数有界、压缩在可接受时间内完成。被省略的内容在 checkpoint 里
  // 明确写出来，不会假装摘要覆盖了它。
  //
  // 1.41.4：**再按「一个窗口」封顶**。只按 `maxSegments × segmentTokens`（1M 窗口下
  // 是 32 × 120K ≈ 3.85M tokens）封顶时，3 倍于窗口的会话会切成 ~15 段、跑 15+ 次
  // 模型调用（每段 120K 输入，单次可能要几十秒到几分钟）——现场（session-a112bb06，
  // 3.3M tokens）因此每次都在 300 秒上限处被掐断。压缩后的上下文只有"摘要 + 最近尾部"，
  // 摘要超过一个窗口的原文既读不完也塞不进，所以把**工作量**收敛到 `available`
  // （≈ 有效窗口）以内：更新更近的内容，丢掉最旧的部分。
  const workTokens = (() => {
    const bySegments = budget.segmentTokens * budget.maxSegments;
    const available = Number(budget.available);
    if (Number.isFinite(available) && available > 0) return Math.min(bySegments, available);
    return bySegments;
  })();
  const budgetChars = Math.max(256, workTokens * CHARS_PER_TOKEN);
  let omittedChars = 0;
  if (transcript.chars > budgetChars) {
    // 1.45.0：**保头保尾、丢中间**（旧实现是「整段丢最旧」）。
    //
    // 旧实现从最新一行往前累积到预算用完，把最旧的内容整段丢掉。问题在于
    // **最旧的那几行正是任务定义**：用户最初的需求、约束与验收标准全在那里。
    // 丢掉它们之后，压缩出来的 checkpoint 只剩「最近在干什么」，后续回合会
    // 反复违背最初定下的约束——这是「关键上下文丢失」最直接的来源。
    //
    // 现在保留两段锚点：
    //  - **头部锚点**：最早的若干行（任务定义与最初的关键决策），最多占预算的一小部分；
    //  - **尾部**：最新内容，按剩余预算从新到旧累积。
    // 中间被丢弃的部分用一条显式标记写进 checkpoint，不假装摘要覆盖了它。
    const markerReserve = 256;
    const headBudget = Math.max(256, Math.floor((budgetChars - markerReserve) * HEAD_ANCHOR_RATIO));
    const head = [];
    let headChars = 0;
    for (let index = 0; index < transcript.lines.length; index += 1) {
      const line = transcript.lines[index];
      const length = line.length + 1;
      if (headChars + length > headBudget) break;
      head.push(line);
      headChars += length;
    }
    // 头部锚点至少要留下第一条（任务定义），超预算时截断而不是整条丢掉。
    if (head.length === 0 && transcript.lines.length > 0) {
      const clipped = clipText(transcript.lines[0], headBudget, 'opening task context');
      head.push(clipped);
      headChars = clipped.length + 1;
    }
    const room = Math.max(256, budgetChars - markerReserve - headChars);
    const tail = [];
    let tailChars = 0;
    for (let index = transcript.lines.length - 1; index >= head.length; index -= 1) {
      const line = transcript.lines[index];
      const length = line.length + 1;
      if (tailChars + length > room) break;
      tail.unshift(line);
      tailChars += length;
    }
    if (tail.length === 0 && transcript.lines.length > head.length) {
      tail.push(transcript.lines[transcript.lines.length - 1] ?? '');
      tailChars = (tail[0] ?? '').length + 1;
    }
    const dropped = transcript.lines.length - head.length - tail.length;
    omittedChars = Math.max(0, transcript.chars - headChars - tailChars);
    log(
      'warn',
      `[dsh-session-enhance/compact] compact input ${transcript.chars} chars exceeds the `
        + `${budgetChars}-char work budget; keeping the first ${head.length} line(s) (task context) and the `
        + `newest ${tail.length} line(s), dropping ${dropped} line(s) in between `
        + `(~${Math.ceil(omittedChars / CHARS_PER_TOKEN)} tokens) to bound compaction time`,
    );
    const marker = dropped > 0
      ? `[${dropped} older line(s) omitted: compaction was bounded to keep the opening task context `
        + `(first ${head.length} line(s)) and the newest ${tail.length} line(s) so the summarization `
        + 'could finish in time]'
      : null;
    transcript.lines = [
      ...head,
      ...(marker === null ? [] : [marker]),
      ...tail,
    ];
    transcript.chars = transcript.lines.join('\n').length;
    maxChars = Math.max(256, budget.segmentTokens * CHARS_PER_TOKEN);
    segments = planSegments(transcript.lines, maxChars);
    // 省略标记本身也占地方：段数仍超上限就继续收窄尾部，直到收敛（有界循环，最多 8 轮）。
    // 头部锚点始终保留——它比尾部多出来的几行更接近「不可丢」的信息。
    let keepTail = [...tail];
    for (let round = 0; round < 8 && segments.length > budget.maxSegments; round += 1) {
      keepTail = keepTail.slice(Math.max(1, Math.ceil(keepTail.length / 2)));
      transcript.lines = [
        ...head,
        ...(marker === null ? [] : [marker]),
        ...keepTail,
      ];
      transcript.chars = transcript.lines.join('\n').length;
      maxChars = Math.max(256, Math.ceil(transcript.chars / budget.maxSegments));
      segments = planSegments(transcript.lines, maxChars);
    }
  }
  if (segments.length > budget.maxSegments) {
    maxChars = Math.max(256, Math.ceil(transcript.chars / budget.maxSegments));
    segments = planSegments(transcript.lines, maxChars);
  }
  if (segments.length > budget.maxSegments) {
    throw new Error(
      `chunked compaction aborted: ${segments.length} segments exceed the ${budget.maxSegments}-segment ceiling`,
    );
  }
  log(
    'info',
    `[dsh-session-enhance/compact] chunked summary: ${segments.length} segment(s), `
      + `~${Math.ceil(transcript.chars / CHARS_PER_TOKEN)} tokens, segment≈${Math.ceil(maxChars / CHARS_PER_TOKEN)} tokens, `
      + `available=${budget.available}`,
  );

  /**
   * 摘要一段；段内再超限时二分重试。
   *
   * @param {string} text - 段文本。
   * @param {{ index: number, total: number, truncated?: boolean }} meta - 元信息。
   * @param {number} depth - 二分深度。
   * @returns {Promise<string>} 段摘要文本。
   */
  async function mapWithRecovery(text, meta, depth) {
    throwIfAborted();
    countCall();
    // 1.32.0：层级要点只在这里注入一次，二分/截断重试都会继承（meta 是不可变拷贝）。
    const segmentMeta = focus === '' ? meta : { ...meta, focus };
    try {
      const result = await deps.mapSegment(segmentPrompt(text, segmentMeta), segmentMeta, signal);
      return typeof result?.text === 'string' ? result.text : '';
    } catch (error) {
      // 1.42.0：栈溢出 / 输出上限截断同样走「更小输入」的恢复路径，不再整次判死。
      if (!isRecoverable(error)) throw error;
      log(
        'warn',
        `[dsh-session-enhance/compact] segment ${meta.index}/${meta.total} hit a recoverable summary failure at depth ${depth} `
          + `(${text.length} chars): ${String(error?.message ?? error).slice(0, 140)}; splitting to fit`,
      );
      if (depth >= budget.maxSplitDepth) {
        const smaller = truncateText(text, Math.max(256, Math.floor(text.length / 2)));
        countCall();
        const retry = await deps.mapSegment(
          segmentPrompt(smaller, { ...meta, truncated: true }),
          { ...meta, truncated: true },
          signal,
        );
        return typeof retry?.text === 'string' ? retry.text : '';
      }
      const [head, tail] = splitText(text);
      if (tail === '') {
        const smaller = truncateText(text, Math.max(256, Math.floor(text.length / 2)));
        countCall();
        const retry = await deps.mapSegment(
          segmentPrompt(smaller, { ...meta, truncated: true }),
          { ...meta, truncated: true },
          signal,
        );
        return typeof retry?.text === 'string' ? retry.text : '';
      }
      const left = await mapWithRecovery(head, meta, depth + 1);
      const right = await mapWithRecovery(tail, meta, depth + 1);
      return `${left}\n\n${right}`;
    }
  }

  /** 段摘要收集（顺序执行，避免并发触发提供方限流）。 */
  const partials = [];
  for (let index = 0; index < segments.length; index += 1) {
    throwIfAborted();
    const text = await mapWithRecovery(segments[index], { index: index + 1, total: segments.length }, 0);
    if (text.trim() === '') {
      throw new Error(`chunked compaction aborted: segment ${index + 1} produced no summary text`);
    }
    partials.push(text.trim());
  }

  /**
   * 把段摘要合并到能一次总摘要为止（段数多、窗口小时可能需要多轮）。
   *
   * @param {string[]} list - 段摘要。
   * @returns {Promise<string>} 合并后的摘要文本。
   */
  async function reducePartials(list) {
    // 1.45.0：段摘要超长时用 `clipSummaryText` 而不是裸头尾截断——
    // 段摘要的中段往往正是「错误原文 / 文件路径 / 待办」，头尾截断会把它们整段丢掉。
    let current = list.map((text) => clipSummaryText(text, MAX_PARTIAL_CHARS));
    let round = 0;
    while (current.length > 1) {
      throwIfAborted();
      round += 1;
      if (round > 12) throw new Error('chunked compaction aborted: reduce rounds exceeded 12');
      const batchChars = Math.max(1_024, Math.floor(maxChars * 0.8));
      /** @type {string[][]} */
      const batches = [];
      let batch = [];
      let batchSize = 0;
      for (const text of current) {
        const cost = text.length + (batch.length === 0 ? 0 : 2);
        if (batch.length > 0 && batchSize + cost > batchChars) {
          batches.push(batch);
          batch = [];
          batchSize = 0;
        }
        batch.push(text);
        batchSize += cost;
      }
      if (batch.length > 0) batches.push(batch);
      if (batches.length === current.length) {
        // 无法合并（每个都单独成批）：强制两两合并，避免死循环。
        batches.length = 0;
        for (let index = 0; index < current.length; index += 2) {
          batches.push(current.slice(index, index + 2));
        }
      }
      const next = [];
      for (let index = 0; index < batches.length; index += 1) {
        const joined = batches[index].join('\n\n');
        if (batches[index].length === 1) {
          next.push(joined);
          continue;
        }
        const text = await mapWithRecovery(
          joined,
          { index: index + 1, total: batches.length },
          0,
        );
        next.push(text.trim() === '' ? joined : text.trim());
      }
      current = next;
    }
    return current[0] ?? '';
  }

  const merged = (() => {
    // 段摘要总字符不多时直接拼给「总摘要」，省掉一次 reduce 调用；只有它自己也放不下
    // 预算时才递归合并（map-reduce 的 reduce 级）。`budget.available` 已经扣过指令预留，
    // 这里不能再加一次，否则小窗口下永远误判「放不下」。
    const systemChars = systemMessages.reduce((sum, message) => sum + contentChars(message?.content) + 8, 0);
    const combinedChars = partials.reduce((sum, text) => sum + text.length + 8, 0);
    const estimatedFinal = Math.ceil((systemChars + combinedChars) / CHARS_PER_TOKEN);
    return estimatedFinal <= budget.available
      ? partials.map((text) => clipSummaryText(text, MAX_PARTIAL_CHARS)).join('\n\n')
      : undefined;
  })();
  const body = merged ?? (await reducePartials(partials));
  const finalText = `Here are the consolidated summaries of the earlier conversation, in order:\n\n${body}`;

  /**
   * 总摘要；若因 system 头过大而超限，依次去掉 system、再截断正文重试。
   *
   * @param {readonly any[]} systemPart - system 消息。
   * @param {string} body - 正文。
   * @param {number} depth - 重试深度。
   * @returns {Promise<any>} 官方 SummaryResult。
   */
  async function synthesizeFinal(systemPart, body, depth) {
    throwIfAborted();
    const messagesToSend = [...systemPart, plainUserMessage(body)];
    try {
      const result = await deps.synthesize({ messages: messagesToSend }, signal);
      if (result !== null && typeof result === 'object') {
        // 结果由多次调用合成，`llmStreamCall: true` 不再成立（官方 seam 支持无标记的 summarizer）。
        const { llmStreamCall: _unmarked, ...rest } = result;
        return rest;
      }
      return result;
    } catch (error) {
      // 1.42.0：栈溢出 / 输出上限截断也按可回退处理（去掉 system 头、截断正文再试），
      // 否则「总摘要」这一步会把前面所有段摘要一起白做。
      if (!isRecoverable(error) || depth >= 2) throw error;
      log('warn', '[dsh-session-enhance/compact] final synthesis hit a recoverable summary failure; retrying without system/tools');
      if (systemPart.length > 0) return synthesizeFinal([], body, depth + 1);
      // 1.45.0：截断正文时保留信号行（错误 / 路径 / 待办），而不是把中段整段丢掉。
      return synthesizeFinal([], clipSummaryText(body, Math.max(512, Math.floor(body.length / 2))), depth + 1);
    }
  }

  return synthesizeFinal(systemMessages, finalText, 0);
}

/**
 * 构造一个带 `ABORTED` 码的取消错误（与 LlmError 的码同值）。
 *
 * @returns {Error & { code: string }} 错误。
 */
function abortError() {
  const error = /** @type {Error & { code: string }} */ (new Error('chunked compaction aborted by caller'));
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}
