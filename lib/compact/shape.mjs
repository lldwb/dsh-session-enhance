/**
 * 摘要输入瘦身（shape）：**压缩前**把「体积大但信息密度低」的内容降采样。
 *
 * ## 为什么需要它（现有实现的两个真实缺陷）
 *
 * 现有压缩链路（官方单次摘要 + 本插件分块摘要）都把 `input.messages` **原样**交给模型，
 * 于是两类内容按原体积进入摘要预算：
 *
 * 1. **工具调用的 `arguments`**：一次 `write_file` / `edit_file` 的参数就是整份文件内容
 *    （实测常见 5–40K 字符），`shell` 的参数是整段脚本。摘要在语义上只需要
 *    「调了哪个工具、目标是哪个路径 / 哪条命令」，却要为整份文件正文付预算。
 * 2. **工具结果正文**：一次 `read` / `grep` / 构建日志动辄上万字符，其中 99% 是
 *    中间过程；真正要留给后续回合的只有**错误行、结论行、路径与标识符**。
 *
 * 后果是双重的：无关内容挤占段预算（**无关内容保留**），而真正承载意图的
 * user / assistant 文本与未完成工作被挤到预算之外、被「丢最旧内容」策略整段丢弃
 * （**关键上下文丢失**）。
 *
 * ## 做法（只降采样，不删结构）
 *
 * - **不删除任何消息、不删除任何内容块**：tool-call 与 tool result 的协议配对必须保持，
 *   否则提供方直接拒绝请求。瘦身后每条消息、每个块的 `type` 与 `role` 都原样保留。
 * - **tool result 文本**：保留头尾 + **优先保留信号行**（错误 / 失败 / 异常 / 路径 /
 *   关键标识符），中间过程折叠成一行标注。
 * - **tool-call `arguments`**：JSON 解析后逐字段处理——短字段（路径、命令、标识符）
 *   原样保留，超长字符串值头尾截断并标注原长；解析失败时退回整串头尾截断。
 * - **user / assistant 文本**：阈值远高于工具内容（人写的话信息密度高），只做兜底截断。
 * - **最近 N 条消息不瘦身**：当前回合正在用的现场必须原样留给摘要。
 *
 * ## 与官方机制的兼容
 *
 * 官方 `summarize(input, agent, signal)` 的输入契约是 `{ messages, tools }`，
 * 本模块返回的仍是同一形状（`messages` 数组、`tools` 原样透传），只改写块内文本。
 * 压缩事务、表层替换、checkpoint 落盘全部仍由官方完成。
 *
 * @module dsh-session-enhance/lib/compact/shape
 */

/** 单条 tool result 文本保留的字符上限。 */
export const DEFAULT_TOOL_RESULT_CHARS = 2_000;

/** 单个 tool-call `arguments` 保留的字符上限。 */
export const DEFAULT_TOOL_CALL_ARG_CHARS = 800;

/** 单个 arguments 字段值保留的字符上限（路径 / 命令 / 短参数远小于它）。 */
export const DEFAULT_ARG_VALUE_CHARS = 240;

/**
 * 单条 user / assistant 文本保留的字符上限。
 *
 * **默认 0 = 不裁剪**。人写的文本是信息密度最高、也最不能丢的内容——
 * 压缩的目的正是把它们留下；把用户需求截成 8K 字符等于制造「关键上下文丢失」。
 * 需要时可在 profile 补丁里显式配置一个上限（极端场景：单条消息粘贴了整份文件）。
 */
export const DEFAULT_TEXT_CHARS = 0;

/** 最近多少条消息**不瘦身**（当前回合的现场必须原样保留）。 */
export const DEFAULT_KEEP_RECENT_MESSAGES = 6;

/** 头尾截断时头部占比（其余给尾部）。 */
const HEAD_RATIO = 0.62;

/**
 * 信号行判据：命中这些词的行优先保留（错误 / 失败 / 关键结论 / 待办）。
 *
 * 刻意保持宽松：宁可多留几行，也不要把「失败原因」折叠掉——那正是压缩后最常丢、
 * 也最贵的信息。
 */
const SIGNAL_LINE = /(?:error|fail(?:ed|ure|s)?|exception|traceback|panic|fatal|warn(?:ing)?|denied|refused|not found|cannot|unable|invalid|missing|timeout|exit code|status\s*[:=]|\bE\d{3,}\b|错误|失败|异常|警告|无法|找不到|超时|待办|todo|fixme|next step|blocked)/i;

/**
 * 定位行判据：路径 / 文件名 / `行:列` 形式的定位信息。
 *
 * 1.45.0 修正：早期版本用 `\b(?:line|seq|commit|sha)\b` 这样的**裸词**，结果
 * `noise line 12` 这类纯噪音行全部命中、把信号预算吃光，真正的错误行反而被折叠掉
 * （单测「tool result 保留头尾 + 信号行」抓到的真实缺陷）。现在只认「看起来确实是
 * 定位信息」的形态：盘符 / 路径分隔符 / 已知源码扩展名 / `:行[:列]`。
 */
const LOCATION_LINE = /(?:[A-Za-z]:[\\/]|\.{0,2}\/[\w.-]+\/|\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|jsx|json|md|py|java|go|rs|yml|yaml|sql|sh|ps1|html|css)\b|:\d+(?::\d+)?\b)/;

/**
 * 阈值是否表示「不裁剪」。
 *
 * `0` / 负数 / 非有限数一律按「不裁剪」处理：配置里写 0 的语义是「关掉这一类瘦身」，
 * 绝不能被 `Math.max(64, …)` 悄悄变成「截到 64 字符」——那会制造最坏的一种失败：
 * 看起来配了「不裁剪」，实际把关键上下文砍没了。
 *
 * @param {unknown} maxChars - 阈值。
 * @returns {boolean} true = 不裁剪。
 */
function isDisabled(maxChars) {
  return typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars <= 0;
}

/**
 * 把一段文本按目标字符数做头尾截断，并标注被折叠的字符数。
 *
 * @param {string} text - 原文。
 * @param {number} maxChars - 目标字符数；`0` / 非法值 = 不裁剪。
 * @param {string} [label] - 标注里用来说明「这是什么」的名词。
 * @returns {string} 截断后的文本；未超限或禁用时原样返回。
 */
export function clipText(text, maxChars, label = 'content') {
  if (typeof text !== 'string') return '';
  if (isDisabled(maxChars)) return text;
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const head = Math.max(32, Math.floor(limit * HEAD_RATIO));
  const tail = Math.max(16, limit - head);
  const removed = text.length - head - tail;
  if (removed <= 0) return text;
  return `${text.slice(0, head)}\n…[${removed} chars of ${label} omitted]…\n${text.slice(text.length - tail)}`;
}

/**
 * 从文本里挑出信号行（错误 / 路径 / 结论），用于在截断时优先保留。
 *
 * @param {string} text - 原文。
 * @param {number} budgetChars - 这些行可用的字符预算。
 * @returns {string[]} 命中的行（保持原顺序）。
 */
export function signalLinesOf(text, budgetChars) {
  if (typeof text !== 'string' || text === '') return [];
  const budget = Math.max(0, Math.floor(budgetChars));
  if (budget === 0) return [];
  const picked = [];
  let used = 0;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.length > 400) continue;
    if (!SIGNAL_LINE.test(line) && !LOCATION_LINE.test(line)) continue;
    const cost = line.length + 1;
    if (used + cost > budget) break;
    picked.push(line);
    used += cost;
  }
  return picked;
}

/**
 * 压缩一条 tool result 文本：头尾 + 信号行，中间折叠。
 *
 * @param {string} text - 原始工具结果文本。
 * @param {number} maxChars - 保留上限。
 * @returns {string} 降采样后的文本。
 */
export function shapeToolResultText(text, maxChars = DEFAULT_TOOL_RESULT_CHARS) {
  if (typeof text !== 'string') return '';
  if (isDisabled(maxChars)) return text;
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return text;
  // 信号行先拿走最多 40% 的预算：失败原因与路径是压缩后最贵的信息。
  const signalBudget = Math.floor(limit * 0.4);
  const signals = signalLinesOf(text, signalBudget);
  const signalChars = signals.reduce((sum, line) => sum + line.length + 1, 0);
  const bodyBudget = Math.max(64, limit - signalChars);
  const head = Math.max(32, Math.floor(bodyBudget * HEAD_RATIO));
  const tail = Math.max(16, bodyBudget - head);
  const removed = Math.max(0, text.length - head - tail);
  const parts = [text.slice(0, head).trimEnd()];
  if (signals.length > 0) {
    parts.push(`…[${removed} chars of tool output omitted; key lines kept:]…`);
    parts.push(...signals);
  } else {
    parts.push(`…[${removed} chars of tool output omitted]…`);
  }
  parts.push(text.slice(text.length - tail).trimStart());
  return parts.join('\n');
}

/**
 * 压缩一个 tool-call 的 `arguments`：保留短字段，长值截断。
 *
 * JSON 解析成功时逐字段处理（路径 / 命令 / 标识符这类短字段原样保留，
 * 文件正文这类长字符串截断并标注原长）；解析失败时整串头尾截断。
 *
 * @param {string} args - 原始 arguments（通常是 JSON 字符串）。
 * @param {number} maxChars - 整体保留上限。
 * @param {number} valueChars - 单个字段值的保留上限。
 * @returns {string} 降采样后的 arguments（仍是合法 JSON 或原样的截断串）。
 */
export function shapeToolCallArguments(
  args,
  maxChars = DEFAULT_TOOL_CALL_ARG_CHARS,
  valueChars = DEFAULT_ARG_VALUE_CHARS,
) {
  if (typeof args !== 'string' || args === '') return typeof args === 'string' ? args : '';
  if (isDisabled(maxChars)) return args;
  const limit = Math.max(64, Math.floor(maxChars));
  if (args.length <= limit) return args;

  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    return clipText(args, limit, 'tool arguments');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return clipText(args, limit, 'tool arguments');
  }

  /** @type {Record<string, unknown>} */
  const shaped = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') {
      shaped[key] = value.length > valueChars
        ? `${value.slice(0, Math.floor(valueChars * HEAD_RATIO))}…[${value.length - valueChars} chars omitted]…${value.slice(value.length - Math.floor(valueChars * 0.25))}`
        : value;
    } else if (Array.isArray(value)) {
      // 数组保留前几项的结构，超长时只留头部（列表通常前几项最有代表性）。
      shaped[key] = value.length > 8 ? [...value.slice(0, 8), `…[${value.length - 8} more items omitted]`] : value;
    } else if (value !== null && typeof value === 'object') {
      let rendered;
      try {
        rendered = JSON.stringify(value);
      } catch {
        rendered = '[unserializable]';
      }
      shaped[key] = rendered.length > valueChars ? clipText(rendered, valueChars, `arguments.${key}`) : value;
    } else {
      shaped[key] = value;
    }
  }

  let rendered;
  try {
    rendered = JSON.stringify(shaped);
  } catch {
    return clipText(args, limit, 'tool arguments');
  }
  return rendered.length <= limit ? rendered : clipText(rendered, limit, 'tool arguments');
}

/**
 * 瘦身后的统计（写压缩日志 / diag 用：回答「这次压缩前砍掉了多少无关内容」）。
 *
 * @typedef {{ messages: number, blocks: number, charsBefore: number, charsAfter: number, toolResults: number, toolCalls: number }} ShapeStats
 */

/**
 * 瘦身一条消息（**不修改入参**，返回新对象）。
 *
 * @param {any} message - 消息。
 * @param {{ toolResultChars?: number, toolCallArgChars?: number, argValueChars?: number, textChars?: number }} [options] - 阈值。
 * @returns {{ message: any, stats: ShapeStats }} 新消息与统计。
 */
export function shapeMessage(message, options = {}) {
  const stats = { messages: 1, blocks: 0, charsBefore: 0, charsAfter: 0, toolResults: 0, toolCalls: 0 };
  if (message === null || typeof message !== 'object') return { message, stats };
  const content = message.content;
  if (typeof content === 'string') {
    const limit = options.textChars ?? DEFAULT_TEXT_CHARS;
    const shaped = clipText(content, limit, 'message text');
    stats.charsBefore = content.length;
    stats.charsAfter = shaped.length;
    return { message: shaped === content ? message : { ...message, content: shaped }, stats };
  }
  if (!Array.isArray(content)) return { message, stats };

  const role = typeof message.role === 'string' ? message.role : '';
  const toolResultChars = options.toolResultChars ?? DEFAULT_TOOL_RESULT_CHARS;
  const toolCallArgChars = options.toolCallArgChars ?? DEFAULT_TOOL_CALL_ARG_CHARS;
  const argValueChars = options.argValueChars ?? DEFAULT_ARG_VALUE_CHARS;
  const textChars = options.textChars ?? DEFAULT_TEXT_CHARS;

  let changed = false;
  const next = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') {
      next.push(block);
      continue;
    }
    stats.blocks += 1;
    let shapedBlock = block;
    if (typeof block.text === 'string') {
      const before = block.text.length;
      stats.charsBefore += before;
      // tool result 的正文降采样最狠；人写的文本阈值高得多。
      const shapedText = role === 'tool'
        ? shapeToolResultText(block.text, toolResultChars)
        : clipText(block.text, textChars, 'message text');
      stats.charsAfter += shapedText.length;
      if (role === 'tool' && shapedText !== block.text) stats.toolResults += 1;
      if (shapedText !== block.text) {
        shapedBlock = { ...block, text: shapedText };
        changed = true;
      }
    } else if (typeof block.arguments === 'string') {
      const before = block.arguments.length;
      stats.charsBefore += before;
      const shapedArgs = shapeToolCallArguments(block.arguments, toolCallArgChars, argValueChars);
      stats.charsAfter += shapedArgs.length;
      if (shapedArgs !== block.arguments) {
        stats.toolCalls += 1;
        shapedBlock = { ...block, arguments: shapedArgs };
        changed = true;
      }
    }
    next.push(shapedBlock);
  }
  return { message: changed ? { ...message, content: next } : message, stats };
}

/**
 * 瘦身整个摘要输入。
 *
 * 最近 `keepRecentMessages` 条消息**原样保留**：它们是当前回合的现场，
 * 摘要模型需要看到未被降采样的工具结果与调用参数。
 *
 * @param {{ messages?: readonly any[], tools?: readonly any[] }} input - 官方摘要输入。
 * @param {{
 *   toolResultChars?: number,
 *   toolCallArgChars?: number,
 *   argValueChars?: number,
 *   textChars?: number,
 *   keepRecentMessages?: number,
 * }} [options] - 阈值。
 * @returns {{ input: { messages: any[], tools?: readonly any[] }, stats: ShapeStats }} 瘦身后的输入与统计。
 */
export function shapeSummaryInput(input, options = {}) {
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const keepRecent = Math.max(0, Math.floor(options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES));
  const protectFrom = Math.max(0, messages.length - keepRecent);
  /** @type {ShapeStats} */
  const stats = { messages: 0, blocks: 0, charsBefore: 0, charsAfter: 0, toolResults: 0, toolCalls: 0 };
  const shaped = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (index >= protectFrom) {
      shaped.push(message);
      continue;
    }
    const result = shapeMessage(message, options);
    shaped.push(result.message);
    stats.messages += result.stats.messages;
    stats.blocks += result.stats.blocks;
    stats.charsBefore += result.stats.charsBefore;
    stats.charsAfter += result.stats.charsAfter;
    stats.toolResults += result.stats.toolResults;
    stats.toolCalls += result.stats.toolCalls;
  }
  return {
    input: { ...(input ?? {}), messages: shaped },
    stats,
  };
}

/**
 * 压缩一段**段摘要**文本（reduce 阶段的输入）。
 *
 * 与 {@link clipText} 的区别：段摘要里被头尾截断掉的中段往往正是决策与结论，
 * 所以这里额外把信号行（错误 / 路径 / 待办）从被折叠的中段里捞回来。
 *
 * @param {string} text - 段摘要原文。
 * @param {number} maxChars - 保留上限。
 * @returns {string} 降采样后的文本；未超限时原样返回。
 */
export function clipSummaryText(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (isDisabled(maxChars)) return text;
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const signalBudget = Math.floor(limit * 0.4);
  const signals = signalLinesOf(text, signalBudget);
  const signalChars = signals.reduce((sum, line) => sum + line.length + 1, 0);
  const bodyBudget = Math.max(64, limit - signalChars);
  const head = Math.max(32, Math.floor(bodyBudget * HEAD_RATIO));
  const tail = Math.max(16, bodyBudget - head);
  const removed = Math.max(0, text.length - head - tail);
  const parts = [text.slice(0, head).trimEnd()];
  parts.push(
    signals.length > 0
      ? `…[${removed} chars omitted; key lines kept:]…`
      : `…[${removed} chars omitted]…`,
  );
  if (signals.length > 0) parts.push(...signals);
  parts.push(text.slice(text.length - tail).trimStart());
  return parts.join('\n');
}

/**
 * 统计一次瘦身实际砍掉了多少（用于日志与诊断）。
 *
 * @param {ShapeStats} stats - `shapeSummaryInput` 的统计。
 * @returns {{ charsBefore: number, charsAfter: number, charsRemoved: number, tokensRemoved: number, toolResults: number, toolCalls: number }} 汇总。
 */
export function describeShape(stats) {
  const charsBefore = stats?.charsBefore ?? 0;
  const charsAfter = stats?.charsAfter ?? 0;
  const charsRemoved = Math.max(0, charsBefore - charsAfter);
  return {
    charsBefore,
    charsAfter,
    charsRemoved,
    tokensRemoved: Math.ceil(charsRemoved / 4),
    toolResults: stats?.toolResults ?? 0,
    toolCalls: stats?.toolCalls ?? 0,
  };
}
