/**
 * 会话查询服务：把 `ctx.sessionQuery` 的原始记录折叠成「人 + 模型都能读」的视图。
 *
 * ## 为什么单独一层
 *
 * 工具定义只需要声明 schema 与渲染，不需要知道 `traceSession` 的树形结构、
 * 标题快照的 `fulfilled/rejected` 包装、或消息事件里文本块藏在 `content` 还是
 * `message.content`。这些形状是随附包的内部约定，随版本变化；把它们收在一处，
 * 升级时只改这个文件，工具 schema 与测试保持稳定。
 *
 * ## 三条设计决定
 *
 * 1. **跨工作区不阻断，但可见**。会话 id 由用户主动从界面复制并粘给模型，
 *    那是用户的明确授权；同时输出里带上目标与会话方的 `workspace`，让模型
 *    自己发现"这不是同一个工作区"，而不是静默读别处的历史。
 * 2. **输出形状固定，失败也固定**。工具返回值会被注册表按 schema 校验，
 *    少一个字段或出现 `null` 就是 `tool returned invalid output`；所以失败
 *    分支也返回同一个对象，空值用 `''` / `0` / `false` 表示。
 * 3. **消息只取语义文本**。`readSurface` 返回当前模型表层事件；工具结果与
 *    未知事件对"这个会话是什么"没有帮助，只保留 user/assistant/system/
 *    developer/summary 五种，并截断超长文本。
 *
 * @module dsh-session-enhance/lib/service
 */

/** 单条消息保留的最大字符数（超长只保留前段，避免一次工具调用喂进整篇历史）。 */
export const MESSAGE_TEXT_LIMIT = 800;

/**
 * 事件类型 → 消息角色。
 *
 * 只列**人对人**的语义事件：`system/message` 与 `developer/message` 是 Agent
 * 框架注入的指令（实测一条 system 消息就有 2700+ 字符），它们描述的是"这个
 * Agent 被要求怎么工作"，不是"这个会话在聊什么"，一并排除；`tool/result`
 * 同理（工具输出本身不值得在概览里复述）。
 */
const ROLE_BY_EVENT_TYPE = new Map([
  ['user/message', 'user'],
  ['assistant/message', 'assistant'],
  ['compaction/summary', 'summary'],
]);

/**
 * 框架每轮注入、但以 `user` 角色落进事件的文本前缀。
 *
 * 这些不是用户说的话：runtime context 与 skill 目录每轮都会重发一遍，一条
 * 动辄上千字符，不滤掉会把"最近消息"挤满噪音（实测 4 条消息里 3 条是注入）。
 * 前缀由随附包生成、文案稳定，且用户真实输入几乎不可能以它们开头——判断
 * 保守且无副作用；真出现误判，也只是少列一条消息，不影响主结论。
 *
 * DSH 0.2.2-rc.2 起，新写入的 runtime-context 文本（快照与清空提醒）整条包在
 * `<system-reminder>` 里，引导语也从 `Current runtime context.` 换成
 * `The following information describes your current session:`。因此这里的
 * 第一前缀 `<system-reminder>` 是 rc.2 的主兜底；其余前缀服务于更早的、
 * 未包装的日志。
 */
const INJECTED_PREFIXES = [
  '<system-reminder>',
  'Current runtime context.',
  // 0.2.2-rc.1 的「清空提醒」是 `Current runtime context: none. Earlier runtime-context
  // snapshots no longer apply.`（冒号，不是句号），rc.2 起它又被 `<system-reminder>` 包住。
  // 两者都要认：前者只在日志带 `source.kind` 时才滤得掉，这里补上字面兜底。
  'Current runtime context:',
  'The following skills are available',
  'Skill instructions:',
  'This is the session runtime context',
  // DSH 0.2.1-alpha.1 起随附组合新增 `time-context` 行，它把「本轮时间采样」
  // 作为一条 user/message 注入（文本首行 `Time sampled while preparing turn N, step M: …`）。
  // 它同样不是用户说的话，不滤掉会出现在「最近消息」和分享页里。
  'Time sampled while preparing',
];

/**
 * `user/message` 事件 `data.source.kind` 上的**框架注入**来源。
 *
 * DSH 0.2.2 的 `user/message` 事件带 `source`（`{ kind, ... }`），把"谁说的"结构化
 * 记下来；比前缀匹配可靠得多（文本措辞会随版本变，source.kind 不会）。目前观测到的
 * 注入来源：
 * - `runtime-context`：工作目录 / 沙箱策略 / 实现路径等每轮快照；
 * - `skill-catalog`：技能目录（文本以 `<system-reminder>` 开头）；
 * - `time-context`：0.2.1-alpha.1 新增的本轮时间采样。
 *
 * 这些事件在「最近消息」和分享页里都是噪音：一条动辄上千字符，会把用户真正说的话挤掉。
 */
const INJECTED_SOURCE_KINDS = new Set(['runtime-context', 'skill-catalog', 'time-context']);

/**
 * 压缩检查点的 `source.kind`（官方 `dsh-compaction` 的 `compactCheckpointSource`）。
 *
 * 压缩落地时写入的是一条 `user/message`，正文是「这是自动生成的检查点…」+
 * `<compacted-summary>…</compacted-summary>`（rc.1 可选后接 `<recent-messages>` 块）。
 * 它不是用户说的话：如果按 `user` 角色原样展示，分享页会把机器摘要伪装成用户发言。
 */
const COMPACT_CHECKPOINT_KIND = 'compact-checkpoint';

/** 摘要块的开标签（官方 `SUMMARY_OPEN_TAG`）。 */
const SUMMARY_OPEN_TAG = '<compacted-summary>';

/** 摘要块的闭标签（官方 `SUMMARY_CLOSE_TAG`）。 */
const SUMMARY_CLOSE_TAG = '</compacted-summary>';

/**
 * 判断一条事件是否是压缩检查点。
 *
 * @param {any} event - 一条表层事件。
 * @returns {boolean} 是检查点时返回 true。
 */
export function isCompactCheckpoint(event) {
  return event?.data?.source?.kind === COMPACT_CHECKPOINT_KIND;
}

/**
 * 从检查点消息里取出真正的摘要文本（剥掉引导语、`<compacted-summary>` 标签与
 * rc.1 的 `<recent-messages>` 块）。
 *
 * 官方把「这是自动生成的检查点，把它当既有背景」那段引导语和摘要放在同一条消息里；
 * DSH 0.4.0-rc.1 的引导语里还会在句子中**内联提到** `<compacted-summary>` /
 * `<recent-messages>`（不是真标签），所以不能直接 `indexOf` 第一个 opening tag；
 * 这里先剥掉成块的 `<recent-messages>…</recent-messages>`，再从最后一个 closing tag
 * 往前找真正的 opening tag。标签缺失时原样返回（宁可多显示，也不要吞内容）。
 *
 * @param {any} event - 检查点事件。
 * @returns {string} 摘要文本。
 */
export function checkpointTextOf(event) {
  const text = messageTextOf(event);
  // 只剥成块的近期消息记录（前后空行 + 独立行标签）；引导语/说明里的内联提及不匹配。
  const withoutRecent = text.replace(/\n\n<recent-messages>\n[\s\S]*?\n<\/recent-messages>/g, '');
  const close = withoutRecent.lastIndexOf(SUMMARY_CLOSE_TAG);
  if (close !== -1) {
    const bordered = withoutRecent.lastIndexOf(`\n\n${SUMMARY_OPEN_TAG}`, close);
    const open = bordered !== -1
      ? bordered + 2
      : withoutRecent.lastIndexOf(SUMMARY_OPEN_TAG, close);
    if (open !== -1 && open < close) {
      return withoutRecent.slice(open + SUMMARY_OPEN_TAG.length, close).trim();
    }
  }
  return text;
}

/**
 * 判断一条 `user/message` 事件是否是框架注入的上下文。
 *
 * 优先看 `data.source.kind`（0.2.2 的稳定信号）；日志里没有 source 时回退到文本前缀。
 *
 * @param {any} event - 一条表层事件。
 * @returns {boolean} 是注入上下文时返回 true。
 */
export function isInjectedUserEvent(event) {
  const kind = event?.data?.source?.kind;
  if (typeof kind === 'string' && INJECTED_SOURCE_KINDS.has(kind)) return true;
  const text = messageTextOf(event);
  return text === '' ? false : looksInjected(text);
}

/**
 * 判断一段文本是否是框架注入的上下文。
 *
 * @param {string} text - 消息文本。
 * @returns {boolean} 是注入文本时返回 true。
 */
export function looksInjected(text) {
  return INJECTED_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** 空会话占位：失败分支也返回完整 schema 形状时用它。 */
const EMPTY_SESSION = Object.freeze({
  id: '',
  title: '',
  role: 'root',
  workspace: '',
  createdAt: '',
  agentPreset: '',
  parentSessionId: '',
  delegationDepth: 0,
  isSeeded: false,
  live: false,
  persisted: false,
  isCurrent: false,
});

/**
 * 毫秒时间戳 → ISO 8601 字符串；缺失或非法返回空串。
 *
 * 输出 schema 里 `createdAt` / `time` 都是 string，不允许 `null`，所以这里
 * 统一收口，调用方不必再判空。
 *
 * @param {unknown} timestamp - 毫秒时间戳。
 * @returns {string} ISO 时间，或空串。
 */
export function toIso(timestamp) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/**
 * 判断一个会话在血缘里的身份。
 *
 * - `subagent`：`origin` 只能是 `'subagent'`（`dsh-session` 的 header 校验），
 *   也就是 subagent / teammate 派生的会话；
 * - `fork`：有父会话但不是 subagent（用户从某轮分支出来的会话）；
 * - `root`：没有父会话。
 *
 * @param {{ origin?: string, parentSession?: string }} header - 会话头。
 * @returns {'root'|'subagent'|'fork'} 身份。
 */
export function classifyRole(header) {
  if (header !== null && typeof header === 'object' && header.origin === 'subagent') return 'subagent';
  if (header !== null && typeof header === 'object' && header.parentSession !== undefined) return 'fork';
  return 'root';
}

/**
 * 会话头 → 输出 schema 里的 session 节点。
 *
 * @param {any} header - `SessionHeader`。
 * @param {{ live?: boolean, persisted?: boolean }} availability - 语料库来源标志。
 * @param {string} title - 折叠标题（可能为空）。
 * @param {string} currentId - 调用方会话 id（用于 `isCurrent`）。
 * @returns {any} schema 对齐的会话节点。
 */
export function describeSession(header, availability, title, currentId) {
  return {
    id: typeof header.id === 'string' ? header.id : '',
    title: typeof title === 'string' ? title : '',
    role: classifyRole(header),
    workspace: typeof header.cwd === 'string' ? header.cwd : '',
    createdAt: toIso(header.createdAt),
    agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : '',
    parentSessionId: typeof header.parentSession === 'string' ? header.parentSession : '',
    delegationDepth: typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) ? header.delegationDepth : 0,
    isSeeded: header.isSeeded === true,
    live: availability?.live === true,
    persisted: availability?.persisted === true,
    isCurrent: typeof header.id === 'string' && header.id === currentId,
  };
}

/**
 * 递归展开后代树，父在前、子在后，带深度与父 id。
 *
 * `traceSession` 返回的是嵌套 `{ session, descendants }`；模型读扁平的
 * 列表比读嵌套 JSON 更省 token，也更容易在回答里逐条引用。
 *
 * @param {any[]} nodes - `trace.descendants`。
 * @param {number} depth - 当前深度（根的直接子会话为 1）。
 * @param {string} parentId - 当前父会话 id。
 * @returns {any[]} 扁平节点，每项 `{ record, depth, parentId }`。
 */
export function flattenDescendants(nodes, depth = 1, parentId = '') {
  const flat = [];
  if (!Array.isArray(nodes)) return flat;
  for (const node of nodes) {
    if (node === null || typeof node !== 'object' || node.session === null || typeof node.session !== 'object') continue;
    const header = node.session.header;
    if (header === null || typeof header !== 'object') continue;
    flat.push({ record: node.session, depth, parentId });
    flat.push(...flattenDescendants(node.descendants, depth + 1, typeof header.id === 'string' ? header.id : ''));
  }
  return flat;
}

/**
 * 从一条标题观察里取出纯文本标题。
 *
 * `sessionQuery.readTitleSnapshots()` 的 `SessionTitleObservation.title` 是
 * **`SessionTitleSnapshot` 对象**（`{ title, messageSeqs, source, eventSeq, updatedAt }`，
 * 见 DSH 0.2.2 的 `@deepseek-ai/dsh-session-title/types`），不是字符串。本插件早期
 * 按字符串读（`typeof value.title === 'string'`），所以标题永远为空：分享页退回
 * 「会话分享」、`session_lookup` 显示「（尚未生成标题）」。这里按 0.2.2 的形状取
 * `value.title.title`，同时容忍已经是字符串的观察（测试夹具与更早的观察形状）。
 *
 * @param {unknown} title - `SessionTitleObservation.title`。
 * @returns {string} 纯文本标题；没有标题时返回空串。
 */
export function titleTextOf(title) {
  if (typeof title === 'string') return title;
  if (title !== null && typeof title === 'object' && typeof title.title === 'string') return title.title;
  return '';
}

/**
 * 一次批量读取多个会话的折叠标题；逐会话失败只让该条标题为空。
 *
 * @param {any} sessionQuery - `ctx.sessionQuery`。
 * @param {string[]} sessionIds - 需要标题的会话 id（可重复，服务会去重）。
 * @param {AbortSignal} signal - 取消信号。
 * @returns {Promise<Map<string, string>>} id → 标题。
 */
export async function readTitles(sessionQuery, sessionIds, signal) {
  const titles = new Map();
  if (sessionIds.length === 0) return titles;
  let observations;
  try {
    observations = await sessionQuery.readTitleSnapshots(sessionIds, signal);
  } catch {
    // 标题是锦上添花：整批失败不该让"按 id 找到会话"这个主任务失败。
    return titles;
  }
  if (!Array.isArray(observations)) return titles;
  for (const observation of observations) {
    if (observation === null || typeof observation !== 'object' || observation.status !== 'fulfilled') continue;
    const value = observation.value;
    if (value === null || typeof value !== 'object') continue;
    const id = typeof observation.sessionId === 'string' ? observation.sessionId : value.session?.id;
    if (typeof id !== 'string') continue;
    const title = titleTextOf(value.title);
    if (title === '') continue;
    titles.set(id, title);
  }
  return titles;
}

/**
 * 会话 id 里那段 UUID（8-4-4-4-12）。
 *
 * 同一个会话在用户和模型手里有三种写法，指向的是同一份日志：
 *
 * - `session-<uuid>`：**根会话**在 header 里的真实 id，也是官方界面「复制会话 ID」复制的内容；
 * - `<uuid>`：**子代理会话**的真实 id（`origin: "subagent"` 的会话没有前缀），同时也是
 *   `~/.dsh/sessions/<workspace>/subagents/<uuid>/` 的目录名；
 * - `dsh-session-session-<uuid>.zip`：会话导出文件名（用户用 `@` 引用 zip 时就是它）。
 *
 * 真实事故（2026-11-15）：用户在会话里写 `session-559eb381-…会话提到的…`，模型把前缀
 * 丢掉、还粘上了后面的中文，`session_lookup` 拿整串去精确匹配，直接回「找不到会话」——
 * 而那份会话就在本机、id 完全正常。UUID 才是三种写法之间稳定的身份，见 `matchSessionId`。
 */
const SESSION_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * 从任意写法里取出会话 id 的 UUID 部分。
 *
 * 容忍路径、`.zip` 后缀、`session-` / `dsh-session-` 前缀，以及 id 后面粘着的正文
 * （用户手打「`session-…会话提到的…`」时没有分隔符）。取不到返回空串。
 *
 * @param {unknown} value - 用户或模型给的会话 id 写法。
 * @returns {string} 小写 UUID，或空串。
 */
export function sessionUuidOf(value) {
  if (typeof value !== 'string') return '';
  const match = SESSION_UUID.exec(value);
  return match === null ? '' : match[0].toLowerCase();
}

/**
 * 取错误对象上的稳定错误码；没有就返回空串。
 *
 * @param {unknown} error - 抛出来的错误。
 * @returns {string} 错误码。
 */
export function errorCodeOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
}

/**
 * 精确 id 没命中时，按 UUID 在语料库里找回真实会话 id。
 *
 * 只比对 UUID、不比对字符串前后缀：三种写法之间没有统一的前缀规则（根会话有
 * `session-`、子代理没有、导出文件名还多一层 `dsh-session-`），UUID 才是同一份
 * 日志的稳定身份。找不到时返回 `status: 'none'`；语料库列不出来时返回
 * `'unavailable'` 并把原因带出去——「回查也失败了」和「确实没有这个会话」必须
 * 能区分（静默 `catch` 会让前者伪装成后者）。
 *
 * @param {any} sessionQuery - `ctx.sessionQuery`。
 * @param {string} requested - 用户 / 模型给的写法。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns {Promise<{ status: 'none'|'found'|'ambiguous'|'unavailable', id: string, ids: string[], error: string }>} 匹配结果。
 */
export async function matchSessionId(sessionQuery, requested, signal) {
  const none = { status: 'none', id: '', ids: [], error: '' };
  const wanted = sessionUuidOf(requested);
  if (wanted === '') return none;
  if (typeof sessionQuery?.listSessions !== 'function') return none;
  let records;
  try {
    records = await sessionQuery.listSessions(signal);
  } catch (error) {
    // 取消不是「查不到」：原样抛给调用方，别把一次中断记成「会话不存在」。
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return { ...none, status: 'unavailable', error: error instanceof Error ? error.message : String(error) };
  }
  if (!Array.isArray(records)) return none;
  const ids = [];
  for (const record of records) {
    const id = typeof record?.header?.id === 'string' ? record.header.id : '';
    if (id === '') continue;
    if (id !== requested && sessionUuidOf(id) !== wanted) continue;
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length === 1) return { status: 'found', id: ids[0], ids, error: '' };
  if (ids.length > 1) return { status: 'ambiguous', id: '', ids, error: '' };
  return none;
}

/**
 * 按 id 取血缘；精确 id 未命中时用 UUID 归一化再试一次。
 *
 * 快路径不额外读语料库：`traceSession` 自己就会列一次语料库，命中即返回。只有它报
 * `SESSION_QUERY_SESSION_NOT_FOUND` 时，才为「用户写法不规范」这种真实场景多付一次
 * listing——这条路径的收益是「怎么写都能读到」，代价只落在失败调用上。
 *
 * @param {any} sessionQuery - `ctx.sessionQuery`。
 * @param {string} requested - 请求的 id（可能是裸 UUID / 导出文件名 / 带正文的粘贴）。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns {Promise<{ trace: any, id: string, resolvedFrom: string, match: any }>} 命中时 `trace` 非空；
 *   未命中时 `trace` 为 `null`，`match` 说明是没找到、不唯一、还是回查失败。
 */
export async function traceSessionById(sessionQuery, requested, signal) {
  try {
    const trace = await sessionQuery.traceSession(requested, signal);
    return { trace, id: requested, resolvedFrom: '', match: undefined };
  } catch (error) {
    if (errorCodeOf(error) !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error;
    const match = await matchSessionId(sessionQuery, requested, signal);
    if (match.status !== 'found') return { trace: null, id: requested, resolvedFrom: '', match };
    const trace = await sessionQuery.traceSession(match.id, signal);
    return { trace, id: match.id, resolvedFrom: requested, match };
  }
}

/**
 * 把任意写法归一化成真实会话 id；找不到时原样返回。
 *
 * 给「只需要一个 id、不需要血缘」的调用方用（例如分享状态查询按 id 找记录）。
 *
 * @param {any} sessionQuery - `ctx.sessionQuery`。
 * @param {string} requested - 用户 / 模型给的写法。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns {Promise<{ id: string, resolvedFrom: string, match: any }>} `id` 为真实 id（找不到时等于 `requested`）。
 */
export async function resolveSessionId(sessionQuery, requested, signal) {
  const match = await matchSessionId(sessionQuery, requested, signal);
  if (match.status !== 'found') return { id: requested, resolvedFrom: '', match };
  return { id: match.id, resolvedFrom: match.id === requested ? '' : requested, match };
}

/**
 * 从一条表层事件里取出可读文本。
 *
 * 事件形状由 `dsh-session` 的折叠器决定，文本块可能位于三处：
 * `data.content`（user/message、tool/ptc-dispatch）、`data.message.content`
 * （assistant/system/developer/tool）、`data.summary`（compaction/summary，
 * 它本身是 content 数组）。三处都试，取不到就是空串。
 *
 * @param {any} event - 一条会话事件。
 * @returns {string} 拼接后的纯文本。
 */
export function messageTextOf(event) {
  const data = event?.data;
  if (data === null || typeof data !== 'object') return '';
  const blocks = Array.isArray(data.content)
    ? data.content
    : Array.isArray(data.message?.content)
      ? data.message.content
      : Array.isArray(data.summary)
        ? data.summary
        : [];
  const parts = [];
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * 截断超长文本，保留前段并标记。
 *
 * @param {string} text - 原文。
 * @param {number} limit - 最大字符数。
 * @returns {string} 可能被截断的文本。
 */
export function truncateText(text, limit = MESSAGE_TEXT_LIMIT) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…（已截断，原长 ${text.length} 字符）`;
}

/**
 * 单条表层事件 → 语义消息；不是「人对人」的消息时返回 `undefined`。
 *
 * 抽出来是因为两处要用同一套过滤规则：目标会话的最近消息（`messagesOf`）与谱系里
 * 每个会话的摘要（`nestedDigestOf`）。规则一旦分叉，摘要里就会冒出目标会话里看不到的
 * 噪音（注入上下文、工具结果），模型会以为那些是会话内容。
 *
 * @param {any} event - 一条会话事件。
 * @param {number} textLimit - 单条消息最大字符数。
 * @returns {any|undefined} schema 对齐的消息对象，或 `undefined`。
 */
export function messageFromEvent(event, textLimit = MESSAGE_TEXT_LIMIT) {
  if (event === null || typeof event !== 'object') return undefined;
  // 压缩检查点不是用户发言：它是一条带 `compact-checkpoint` 来源的 user/message，
  // 必须按 summary 角色展示，否则分享页会把机器摘要伪装成「用户说的话」。
  const checkpoint = isCompactCheckpoint(event);
  const role = checkpoint ? 'summary' : ROLE_BY_EVENT_TYPE.get(event.type);
  if (role === undefined) return undefined;
  const text = checkpoint ? checkpointTextOf(event) : messageTextOf(event);
  if (text === '') return undefined;
  if (isInjectedUserEvent(event)) return undefined;
  return {
    seq: typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : 0,
    type: event.type,
    role,
    text: truncateText(text, textLimit),
    time: toIso(event.time),
  };
}

/**
 * 表层事件 → 最近 N 条语义消息。
 *
 * @param {any} surface - `sessionQuery.readSurface` 的返回值。
 * @param {number} limit - 最多保留多少条（取最后 N 条）。
 * @param {number} [textLimit] - 单条消息最大字符数；默认用概览上限，分享页会传更大值。
 * @returns {any[]} schema 对齐的消息列表。
 */
export function messagesOf(surface, limit, textLimit = MESSAGE_TEXT_LIMIT) {
  const events = Array.isArray(surface?.events) ? surface.events : [];
  const messages = [];
  for (const event of events) {
    const message = messageFromEvent(event, textLimit);
    if (message !== undefined) messages.push(message);
  }
  return messages.slice(-limit);
}

/**
 * 谱系内容读取：一次最多读多少个「非目标」会话。
 *
 * 一个会话可能有几十个后代；每个都要读一份完整日志（解压 + 重放校验），成本随数量
 * 线性上升。上限的存在是为了「一次工具调用别变成批量导入」——超出时摘要里明说
 * 「还有 N 个没读」，并提示怎么缩小范围，而不是悄悄截断。
 */
export const NESTED_SESSION_CAP = 20;

/** 每个嵌套会话默认返回多少条最近消息。 */
export const DEFAULT_NESTED_MESSAGE_LIMIT = 2;

/** 每个嵌套会话最多返回多少条最近消息。 */
export const MAX_NESTED_MESSAGE_LIMIT = 10;

/** 嵌套会话里单条消息的字符上限（比目标会话更紧：它们是背景，不是主角）。 */
export const NESTED_TEXT_LIMIT = 400;

/** 嵌套会话里「任务」一行的字符上限。 */
export const NESTED_TASK_LIMIT = 200;

/**
 * 把外部传入的「每个会话返回几条消息」收口到合法区间。
 *
 * @param {unknown} value - 模型传入的 `nestedMessageLimit`。
 * @returns {number} 收口后的条数。
 */
export function clampNestedMessageLimit(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_NESTED_MESSAGE_LIMIT;
  if (number < 1) return 1;
  if (number > MAX_NESTED_MESSAGE_LIMIT) return MAX_NESTED_MESSAGE_LIMIT;
  return number;
}

/**
 * 一次遍历算出「这个会话被交办了什么 + 最近干了什么」。
 *
 * 单独写而不是复用 `messagesOf`，是因为 `messagesOf` 只给最后 N 条；而嵌套会话最有用
 * 的两端是**第一条用户消息**（它的任务）与**最后几条消息**（结果/状态）。这里用环形
 * 缓冲一次扫完，不额外保留整段历史。
 *
 * @param {any} surface - `sessionQuery.readSurface` 的返回值。
 * @param {number} limit - 保留多少条最近消息。
 * @returns {{ task: string, messages: any[] }} 任务文本与最近消息。
 */
export function nestedDigestOf(surface, limit) {
  const events = Array.isArray(surface?.events) ? surface.events : [];
  const recent = [];
  let task = '';
  for (const event of events) {
    const message = messageFromEvent(event, NESTED_TEXT_LIMIT);
    if (message === undefined) continue;
    if (task === '' && message.role === 'user') task = truncateText(message.text, NESTED_TASK_LIMIT);
    recent.push(message);
    if (recent.length > limit) recent.shift();
  }
  return { task, messages: recent };
}

/**
 * 读一个「非目标」会话的摘要（任务 + 最近消息）。
 *
 * 读失败**不让整次查询失败**：谱系里某一份日志损坏（真实发生过）时，其余会话的内容
 * 仍然有价值。但失败必须写进 `error` 并在摘要里显示——静默空内容会让「读不出来」
 * 看起来像「这个子会话什么都没做」。
 *
 * @param {any} sessionQuery - `ctx.sessionQuery`。
 * @param {{ record: any, relation: 'ancestor'|'descendant', depth: number, parentId: string }} item - 谱系节点。
 * @param {number} limit - 保留多少条最近消息。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns {Promise<any>} 嵌套会话节点（schema 对齐）。
 */
export async function readNestedSession(sessionQuery, item, limit, signal) {
  const header = item.record?.header;
  const id = typeof header?.id === 'string' ? header.id : '';
  const node = {
    id,
    title: '',
    role: classifyRole(header),
    relation: item.relation,
    depth: typeof item.depth === 'number' && Number.isFinite(item.depth) ? item.depth : 0,
    parentId: typeof item.parentId === 'string' ? item.parentId : '',
    task: '',
    messages: [],
    error: '',
  };
  if (id === '') return node;
  try {
    const surface = await sessionQuery.readSurface(id, signal);
    const digest = nestedDigestOf(surface, limit);
    node.task = digest.task;
    node.messages = digest.messages;
  } catch (error) {
    node.error = error instanceof Error ? error.message : String(error);
  }
  return node;
}

/**
 * 把「取血缘失败」翻译成给模型看的文案。
 *
 * 三个工具（lookup / overview / search / read）共用同一套失败语义：不唯一要列候选、
 * 回查失败要带原始错误、确实没有要给三种写法的提示。文案分叉会让模型在不同工具里
 * 看到互相矛盾的结论，所以只留这一份。
 *
 * @param {string} targetId - 请求的会话 id。
 * @param {any} match - `traceSessionById` 返回的 `match`（可能为 `undefined`）。
 * @returns {string} markdown 失败说明。
 */
export function resolveFailureSummary(targetId, match) {
  if (match?.status === 'ambiguous') {
    return [
      `❌ 会话 ID \`${targetId}\` 不唯一，按 UUID 匹配到 ${match.ids.length} 个会话：`,
      '',
      ...match.ids.map((id) => `- \`${id}\``),
      '',
      '请改用完整 id 再查一次。',
    ].join('\n');
  }
  // 回查语料库也失败时把原因带出去：别让「存储不可用」看起来像「会话不存在」。
  const extra = match?.status === 'unavailable' ? `\n\n（另外：按 UUID 回查语料库也失败了：${match.error}）` : '';
  return (
    `❌ 找不到会话 \`${targetId}\`。它可能已被删除、属于另一台机器，或 id 复制得不完整。` +
    '可以传完整 id（`session-<uuid>`）、裸 UUID（子代理会话就是这种写法），' +
    '或会话导出文件名（`dsh-session-session-<uuid>.zip`）。' +
    extra
  );
}

/**
 * 工具调用失败时的完整输出（与成功同形状）。
 *
 * @param {string} targetId - 请求的会话 id。
 * @param {string} summary - 给模型看的失败说明。
 * @returns {any} 输出 schema 对齐的失败结果。
 */
export function failureResult(targetId, summary) {
  return {
    ok: false,
    targetId: typeof targetId === 'string' ? targetId : '',
    session: { ...EMPTY_SESSION },
    ancestors: [],
    subagents: [],
    subagentCount: 0,
    complete: false,
    unresolvedParentId: '',
    inheritedEventCount: 0,
    messages: [],
    nested: [],
    nestedTruncated: 0,
    summary,
    hint: '',
  };
}

/**
 * 把血缘、标题、消息与谱系内容拼成工具输出，并生成给模型读的 markdown 摘要。
 *
 * @param {any} input - `{ trace, titles, currentId, messages, nested, nestedTruncated, includeMessages, inheritedEventCount }`。
 * @returns {any} 工具输出对象。
 */
export function renderLookup(input) {
  const { trace, titles, currentId, messages, includeMessages, inheritedEventCount } = input;
  const surfaceError = typeof input.surfaceError === 'string' ? input.surfaceError : '';
  const resolvedFrom = typeof input.resolvedFrom === 'string' ? input.resolvedFrom : '';
  const nested = Array.isArray(input.nested) ? input.nested : [];
  const nestedTruncated =
    typeof input.nestedTruncated === 'number' && Number.isFinite(input.nestedTruncated) ? input.nestedTruncated : 0;
  const titleOf = (header) => titles.get(header.id) ?? '';

  const target = trace.target;
  const session = describeSession(target.header, target, titleOf(target.header), currentId);
  const ancestors = (Array.isArray(trace.ancestors) ? trace.ancestors : []).map((record) =>
    describeSession(record.header, record, titleOf(record.header), currentId),
  );
  const flat = flattenDescendants(trace.descendants);
  const subagents = flat.map((node) => ({
    ...describeSession(node.record.header, node.record, titleOf(node.record.header), currentId),
    depth: node.depth,
    parentId: node.parentId,
  }));

  const lines = [];
  lines.push(`## 会话 ${session.id}`);
  if (resolvedFrom !== '' && resolvedFrom !== session.id) {
    // 归一化必须说出来：模型下一轮要引用的是真实 id，用户也要知道「我给的写法被认成了哪个会话」。
    lines.push('');
    lines.push(
      `> ℹ️ 你给的 \`${resolvedFrom}\` 与真实 id \`${session.id}\` 是同一个会话` +
        '（裸 UUID / 导出文件名写法），已按 UUID 归一化。',
    );
  }
  lines.push('');
  lines.push(`- 标题：${session.title === '' ? '（尚未生成标题）' : session.title}`);
  lines.push(`- 类型：${session.role === 'root' ? '根会话' : session.role === 'subagent' ? '子代理会话' : '分支会话'}`);
  lines.push(`- 工作区：${session.workspace === '' ? '（未记录）' : `\`${session.workspace}\``}`);
  lines.push(`- 创建时间：${session.createdAt === '' ? '（未知）' : session.createdAt}`);
  if (session.agentPreset !== '') lines.push(`- 预设：\`${session.agentPreset}\``);
  if (session.parentSessionId !== '') lines.push(`- 父会话：\`${session.parentSessionId}\``);
  lines.push(`- 状态：${session.live ? '运行中（live）' : '未运行'} · ${session.persisted ? '已持久化' : '仅内存'}`);
  if (session.isCurrent) lines.push('- 这是**当前会话**。');

  if (ancestors.length > 0) {
    lines.push('');
    lines.push(`### 祖先链（由近到远，共 ${ancestors.length} 个）`);
    for (const ancestor of ancestors) {
      const label = ancestor.title === '' ? '（无标题）' : ancestor.title;
      lines.push(`- \`${ancestor.id}\` · ${label} · ${ancestor.role}`);
    }
    if (trace.complete !== true) {
      lines.push(`- ⚠️ 血缘不完整：父会话 \`${String(trace.unresolvedParentId ?? '')}\` 不在可查询语料里。`);
    }
  }

  lines.push('');
  if (subagents.length === 0) {
    lines.push('### 子代理');
    lines.push('这个会话没有子代理会话。');
  } else {
    lines.push(`### 子代理（共 ${subagents.length} 个，父在前）`);
    for (const subagent of subagents) {
      const indent = subagent.depth > 1 ? '  '.repeat(subagent.depth - 1) : '';
      const label = subagent.title === '' ? '（无标题）' : subagent.title;
      const state = subagent.live ? ' · live' : '';
      lines.push(`${indent}- [d${subagent.depth}] \`${subagent.id}\` · ${label} · ${subagent.createdAt}${state}`);
    }
  }

  if (nested.length > 0) {
    lines.push('');
    lines.push(`### 谱系内会话内容（共 ${nested.length} 个，按「任务 + 最近消息」摘要）`);
    for (const node of nested) {
      lines.push('');
      const label = node.title === '' ? '（无标题）' : node.title;
      const where = node.relation === 'ancestor' ? `祖先 ${node.depth}` : `后代 d${node.depth}`;
      lines.push(`#### [${where}] \`${node.id}\` · ${label}`);
      if (node.parentId !== '') lines.push(`- 上级会话：\`${node.parentId}\``);
      if (node.error !== '') {
        // 读失败 ≠ 什么都没干：把原始错误说出来，别让「读不出来」伪装成「空会话」。
        lines.push(`- ⚠️ **读取失败**：${node.error}`);
        continue;
      }
      if (node.task === '') {
        lines.push('- 任务：（没有可读的用户消息）');
      } else {
        lines.push(`- 任务：${node.task.replace(/\n+/g, ' ').trim()}`);
      }
      if (node.messages.length === 0) {
        lines.push('- 最近消息：无');
      } else {
        lines.push('- 最近消息：');
        for (const message of node.messages) {
          const text = message.text.replace(/\n+/g, ' ').trim();
          lines.push(`  - **${message.role}**（seq ${message.seq}）：${text}`);
        }
      }
    }
    if (nestedTruncated > 0) {
      lines.push('');
      lines.push(
        `> ⚠️ 还有 ${nestedTruncated} 个谱系内会话没读（单次上限 ${NESTED_SESSION_CAP} 个）：` +
          '把 sessionId 指向想细看的那个会话再查一次即可。',
      );
    }
  }

  if (includeMessages === true) {
    lines.push('');
    if (messages.length === 0) {
      lines.push('### 最近消息');
      if (surfaceError !== '') {
        // 关键区分：读失败 ≠ 会话为空。把原始错误原样带出来，别让用户以为历史丢了。
        lines.push(`⚠️ **读取会话表层失败**：${surfaceError}`);
        lines.push('');
        lines.push(
          '这**不是**「会话没有内容」——事件还在磁盘上，但当前读不出来。' +
            '常见原因是日志格式校验失败（例如 `SessionFormatError: tool/result is outside an open turn`），' +
            '那种情况下会话也无法冷恢复。先修日志再读，不要据此判断「历史丢了」。',
        );
      } else {
        lines.push('没有可读的语义消息（会话可能是空的，或表层不含文本）。');
      }
    } else {
      lines.push(`### 最近消息（${messages.length} 条）`);
      for (const message of messages) {
        const text = message.text.replace(/\n+/g, ' ').trim();
        lines.push(`- **${message.role}**（seq ${message.seq}）：${text}`);
      }
    }
  }

  const hints = [];
  if (subagents.length > 0) {
    hints.push('要了解某个子代理具体做了什么，可以再调用本工具把 sessionId 指向它；若部署挂载了 session_event_* 工具，也可按会话 id 读事件。');
  }
  if (includeMessages === false) hints.push('本次未返回消息正文；需要时用 includeMessages=true 再查一次。');
  if (includeMessages === true && nested.length === 0 && (subagents.length > 0 || ancestors.length > 0)) {
    hints.push('本次未读取谱系内其他会话的内容；需要时用 includeNestedMessages=true（默认开启，本次被显式关闭）。');
  }
  if (nested.length > 0) {
    hints.push('谱系内每个会话只给了「任务 + 最近几条消息」；要完整读某一个，把 sessionId 指向它并调大 messageLimit。');
  }
  if (typeof inheritedEventCount === 'number' && inheritedEventCount > 0) {
    hints.push(`该会话是种子会话：前 ${inheritedEventCount} 个事件继承自父会话，消息列表里可能包含父会话内容。`);
  }

  return {
    ok: true,
    targetId: session.id,
    session,
    ancestors,
    subagents,
    subagentCount: subagents.length,
    complete: trace.complete === true,
    unresolvedParentId: typeof trace.unresolvedParentId === 'string' ? trace.unresolvedParentId : '',
    inheritedEventCount: typeof inheritedEventCount === 'number' ? inheritedEventCount : 0,
    messages: includeMessages === true ? messages : [],
    nested,
    nestedTruncated,
    summary: lines.join('\n'),
    hint: hints.join(' '),
  };
}

/**
 * 按会话 id 查一次：血缘 + 标题 + 最近消息 + 谱系内会话内容。
 *
 * @param {{
 *   sessionQuery: any,
 *   sessionId: string,
 *   currentId: string,
 *   includeMessages: boolean,
 *   messageLimit: number,
 *   includeNestedMessages?: boolean,
 *   nestedMessageLimit?: number,
 *   signal?: AbortSignal,
 * }} request - 查询参数。
 * @returns {Promise<any>} 工具输出对象（成功与失败同形状）。
 */
export async function lookupSession(request) {
  const { sessionQuery, sessionId, currentId, includeMessages, messageLimit, signal } = request;
  const includeNestedMessages = request.includeNestedMessages !== false;
  const nestedMessageLimit = clampNestedMessageLimit(request.nestedMessageLimit);
  const targetId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (targetId === '') {
    return failureResult('', '❌ 需要一个会话 ID：请把界面里复制的会话 ID 传进来。');
  }
  if (sessionQuery === undefined || sessionQuery === null) {
    return failureResult(targetId, '❌ 本部署没有会话查询服务（sessionQuery），无法按 id 查会话。');
  }

  let trace;
  let targetIdResolved = targetId;
  let resolvedFrom = '';
  try {
    const resolved = await traceSessionById(sessionQuery, targetId, signal);
    if (resolved.trace === null) return failureResult(targetId, resolveFailureSummary(targetId, resolved.match));
    trace = resolved.trace;
    targetIdResolved = resolved.id;
    resolvedFrom = resolved.resolvedFrom;
  } catch (error) {
    const code = errorCodeOf(error);
    const message = error instanceof Error ? error.message : String(error);
    return failureResult(targetId, `❌ 查询会话失败${code === '' ? '' : `（${code}）`}：${message}`);
  }

  const headers = [trace.target.header, ...(trace.ancestors ?? []).map((record) => record.header)];
  for (const node of flattenDescendants(trace.descendants)) headers.push(node.record.header);
  const titles = await readTitles(
    sessionQuery,
    headers.map((header) => header.id),
    signal,
  );

  let messages = [];
  let inheritedEventCount = 0;
  /** 表层读取失败的原因；空串表示没有失败。 */
  let surfaceError = '';
  if (includeMessages === true) {
    try {
      const surface = await sessionQuery.readSurface(targetIdResolved, signal);
      inheritedEventCount = typeof surface?.inheritedEventCount === 'number' ? surface.inheritedEventCount : 0;
      messages = messagesOf(surface, messageLimit);
    } catch (error) {
      // 表层读取可能因日志损坏或超大历史失败；元信息仍然有价值，不整体失败。
      // 但**必须把原因带出去**：静默返回空消息会让「日志损坏」看起来像「这个会话是空的」，
      // 用户会以为历史丢了（真实事故 2026-11-13：整份日志被判 corrupt，工具却只说
      // 「没有可读的语义消息」）。
      messages = [];
      surfaceError = error instanceof Error ? error.message : String(error);
    }
  }

  // 谱系内容：祖先（如果是子会话，要知道谁派的它）+ 递归后代（子会话、孙会话…）。
  // 每份日志都要整读一次，所以：只在要正文时读、按 NESTED_SESSION_CAP 截断、顺序读
  // （并发读多份几 MB 的日志会把内存和 IO 打成尖峰，收益却是同一批数据）。
  let nested = [];
  let nestedTruncated = 0;
  if (includeMessages === true && includeNestedMessages === true) {
    const items = [
      ...(Array.isArray(trace.ancestors) ? trace.ancestors : []).map((record, index) => ({
        record,
        relation: 'ancestor',
        depth: index + 1,
        parentId: typeof record.header?.parentSession === 'string' ? record.header.parentSession : '',
      })),
      ...flattenDescendants(trace.descendants).map((node) => ({
        record: node.record,
        relation: 'descendant',
        depth: node.depth,
        parentId: node.parentId,
      })),
    ];
    const capped = items.slice(0, NESTED_SESSION_CAP);
    nestedTruncated = Math.max(0, items.length - capped.length);
    for (const item of capped) {
      const node = await readNestedSession(sessionQuery, item, nestedMessageLimit, signal);
      node.title = titles.get(node.id) ?? '';
      nested.push(node);
    }
  }

  return renderLookup({
    trace,
    titles,
    currentId,
    messages,
    nested,
    nestedTruncated,
    includeMessages,
    inheritedEventCount,
    surfaceError,
    resolvedFrom,
  });
}
