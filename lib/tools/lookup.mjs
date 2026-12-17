/**
 * `session_lookup` —— 按会话 id 查「这个会话是什么，以及它有哪些子代理」。
 *
 * 属于「会话增强」组件（Loader 行 `dsh-session-enhance`）。复制会话 ID 由官方 ui-workspace
 * 提供；用户拿到的 id 交给这个工具，Agent 就能回答"这个会话是什么 / 它派生了哪些子代理 / 最近
 * 在做什么"。
 *
 * ## 为什么只有一个工具
 *
 * 这个名字回答的是用户唯一会问的那句话：*我给 Agent 一个会话 id，让它看看那个
 * 会话和它的子代理*。一个工具、三个参数（其中两个有默认值），模型不需要在
 * 目录里挑选。查子代理的更多细节（事件级）应由 `session_event_*` 承担——本插件
 * 不复制那套查询界面。
 *
 * @module dsh-session-enhance/lib/tools/lookup
 */

import { clampNestedMessageLimit, DEFAULT_NESTED_MESSAGE_LIMIT, MAX_NESTED_MESSAGE_LIMIT, lookupSession } from '../service.mjs';
import { arr, obj, prop, text } from './schema.mjs';

/**
 * 消息条数的默认值。
 *
 * 10 条 × 800 字符上限 ≈ 2K token，够回答"这个会话最近在做什么"，又不会
 * 一次调用就把整篇历史喂进上下文。需要更多时模型显式调大 `messageLimit`。
 */
export const DEFAULT_MESSAGE_LIMIT = 10;

/** 消息条数的硬上限，防止一次调用读进过多文本。 */
export const MAX_MESSAGE_LIMIT = 200;

/**
 * 把外部传入的条数收口到 `[1, MAX_MESSAGE_LIMIT]`。
 *
 * @param {unknown} value - 模型传入的 `messageLimit`。
 * @returns {number} 收口后的条数。
 */
export function clampMessageLimit(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_MESSAGE_LIMIT;
  if (number < 1) return 1;
  if (number > MAX_MESSAGE_LIMIT) return MAX_MESSAGE_LIMIT;
  return number;
}

/**
 * 会话节点的 schema。成功与失败分支都返回它（失败时字段为空值），所以
 * `required` 与 `sessionLookup.output.schema` 里的引用保持同一份定义。
 */
export const sessionNode = obj(
  {
    id: prop('string', 'Session ID exactly as stored.'),
    title: prop('string', 'Folded session title, or an empty string when no title has been generated yet.'),
    role: prop('string', '"root", "subagent" (a session spawned by a parent agent), or "fork" (a branch of another session).'),
    workspace: prop('string', 'Working directory recorded in the session header, or an empty string.'),
    createdAt: prop('string', 'ISO 8601 creation timestamp, or an empty string when unknown.'),
    agentPreset: prop('string', 'Agent preset id the session ran with, or an empty string.'),
    parentSessionId: prop('string', 'Parent session id, or an empty string for a root session.'),
    delegationDepth: prop('number', 'Delegation depth recorded in the header; 0 for a root session.'),
    isSeeded: prop('boolean', 'True when the session started from another session’s history.'),
    live: prop('boolean', 'True when the session is currently loaded in memory.'),
    persisted: prop('boolean', 'True when the session has a stored log.'),
    isCurrent: prop('boolean', 'True when this is the session that called the tool.'),
  },
  [
    'id',
    'title',
    'role',
    'workspace',
    'createdAt',
    'agentPreset',
    'parentSessionId',
    'delegationDepth',
    'isSeeded',
    'live',
    'persisted',
    'isCurrent',
  ],
);

/** 子代理节点的 schema：会话节点 + 它在树里的位置。 */
const subagentNode = obj(
  {
    ...sessionNode.properties,
    depth: prop('number', 'Depth below the target session: 1 for a direct child.'),
    parentId: prop('string', 'Id of the parent session node this subagent hangs off.'),
  },
  [...sessionNode.required, 'depth', 'parentId'],
);

/**
 * 一条消息的 schema。
 */
const messageNode = obj(
  {
    seq: prop('number', 'Event sequence number inside the session log.'),
    type: prop('string', 'Raw event type, e.g. "user/message".'),
    role: prop('string', 'Semantic role: user, assistant, or summary. Framework-injected system/developer messages and tool results are omitted.'),
    text: prop('string', 'Plain text of the message, truncated when very long.'),
    time: prop('string', 'ISO 8601 event time, or an empty string.'),
  },
  ['seq', 'type', 'role', 'text', 'time'],
);

/**
 * 谱系内会话（祖先或后代）的内容摘要节点。
 *
 * 为什么单独一个节点而不是复用 `subagentNode`：这里多了「内容」——任务与最近消息，
 * 而且祖先也要能带内容（子会话要能看到「谁派的它、上级当时在做什么」）。
 */
const nestedNode = obj(
  {
    id: prop('string', 'Session ID of this related session.'),
    title: prop('string', 'Folded title, or an empty string.'),
    role: prop('string', '"root", "subagent", or "fork".'),
    relation: prop('string', '"ancestor" (upstream, e.g. the parent of a subagent session) or "descendant" (spawned by the target).'),
    depth: prop('number', 'For a descendant: depth below the target (1 = direct child). For an ancestor: 1 = direct parent, 2 = grandparent, and so on.'),
    parentId: prop('string', 'That session’s own parent session id, or an empty string.'),
    task: prop('string', 'First user message of that session (what it was asked to do), truncated; empty when unreadable or absent.'),
    messages: arr(messageNode, 'That session’s most recent semantic messages, oldest first.'),
    error: prop('string', 'Raw read error when that session’s surface could not be read; empty on success.'),
  },
  ['id', 'title', 'role', 'relation', 'depth', 'parentId', 'task', 'messages', 'error'],
);

/**
 * 构造 `session_lookup` 工具定义。
 *
 * @param {any} ctx - Cordis 插件上下文（`execute` 里现场取服务，避免抓到旧引用）。
 * @returns {any} 工具定义。
 */
export function buildLookupTool(ctx) {
  return {
    name: 'session_lookup',
    description:
      'Inspect one DSH session by ID: title, workspace, preset, parent chain, every subagent session it spawned (recursively, so grandchildren too), and what each of those sessions actually did. ' +
      'Use it when the user pastes a session ID (copied from the session header’s copy button) and asks what that session is, which subagents it has, or what happened across the whole tree. ' +
      'The id may be written any of these ways: the full id (`session-<uuid>`), a bare UUID (subagent sessions have no prefix), or a session export file name (`dsh-session-session-<uuid>.zip`). ' +
      'By default it also reads the content (task + recent messages) of every related session — the target’s ancestors (so a subagent session shows who spawned it) and all of its descendants. ' +
      'Omit sessionId to inspect the current session. Read-only; set includeMessages=false for metadata only, or includeNestedMessages=false to skip related-session content.',
    parameters: obj({
      sessionId: prop(
        'string',
        'Target session ID: full id (`session-<uuid>`), bare UUID (subagent sessions), or an export file name (`dsh-session-session-<uuid>.zip`). Omit to use the current session.',
      ),
      includeMessages: prop(
        'boolean',
        'Return the most recent messages of the target session. Framework-injected system/developer messages and per-turn runtime-context reminders are omitted either way. Defaults to true.',
      ),
      messageLimit: prop(
        'number',
        `How many recent messages to return, 1-${MAX_MESSAGE_LIMIT}. Defaults to ${DEFAULT_MESSAGE_LIMIT}.`,
      ),
      includeNestedMessages: prop(
        'boolean',
        'Also read the content (task + recent messages) of every related session: the ancestors of the target and all of its descendants, recursively. Defaults to true; set false to keep the report metadata-only. Ignored when includeMessages=false.',
      ),
      nestedMessageLimit: prop(
        'number',
        `How many recent messages to show per related session, 1-${MAX_NESTED_MESSAGE_LIMIT}. Defaults to ${DEFAULT_NESTED_MESSAGE_LIMIT}.`,
      ),
    }),
    output: {
      schema: obj(
        {
          ok: prop('boolean', 'False when the lookup failed; `summary` then explains why.'),
          targetId: prop('string', 'The requested session ID (empty when none was given).'),
          session: sessionNode,
          ancestors: arr(sessionNode, 'Known parent chain, nearest first.'),
          subagents: arr(subagentNode, 'Every descendant session, parents before children.'),
          subagentCount: prop('number', 'Number of descendant sessions.'),
          complete: prop('boolean', 'True when the whole lineage is known.'),
          unresolvedParentId: prop('string', 'Parent id missing from the corpus, or an empty string.'),
          inheritedEventCount: prop('number', 'How many events the target inherited from its parent; 0 when none.'),
          messages: arr(messageNode, 'Most recent semantic messages of the target, oldest first; empty when includeMessages is false.'),
          nested: arr(nestedNode, 'Content of related sessions (ancestors + descendants), in ancestor-order then parent-before-child order; empty when not requested.'),
          nestedTruncated: prop('number', 'How many related sessions were not read because of the per-call cap; 0 when none.'),
          summary: prop('string', 'Human-readable markdown report; render this verbatim.'),
          hint: prop('string', 'Optional next-step guidance, or an empty string.'),
        },
        [
          'ok',
          'targetId',
          'session',
          'ancestors',
          'subagents',
          'subagentCount',
          'complete',
          'unresolvedParentId',
          'inheritedEventCount',
          'messages',
          'nested',
          'nestedTruncated',
          'summary',
          'hint',
        ],
      ),
      render: (_args, value) => text(value.summary),
    },
    /**
     * 执行一次查询。
     *
     * `exec.agent.session.id` 是调用方会话 id：省略 `sessionId` 时用它，
     * 于是"看看我这个会话派生了哪些子代理"不需要先知道自己的 id。
     *
     * @param {any} args - 模型参数。
     * @param {any} exec - 注册表提供的执行上下文（`agent`、`signal`）。
     * @returns {Promise<any>} 输出 schema 对齐的结果。
     */
    async execute(args, exec) {
      const currentId = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : '';
      const requested = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
      const sessionId = requested === '' ? currentId : requested;
      return lookupSession({
        sessionQuery: typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : undefined,
        sessionId,
        currentId,
        includeMessages: args?.includeMessages !== false,
        messageLimit: clampMessageLimit(args?.messageLimit),
        includeNestedMessages: args?.includeNestedMessages !== false,
        nestedMessageLimit: clampNestedMessageLimit(args?.nestedMessageLimit),
        signal: exec?.signal,
      });
    },
    presentCall: (args) => {
      const requested = typeof args?.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : '当前会话';
      return { card: 'generic', title: `查找会话：${requested}` };
    },
  };
}
