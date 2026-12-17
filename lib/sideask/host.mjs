/**
 * 「侧边提问」组件的 Host 半。
 *
 * ## 它做什么
 *
 * 侧边会话**不是**原会话的分支：它是一个**普通的新会话**，只是带着一段「询问提示词」
 * （见 `prompt.mjs`）——提示词里写明参考会话 id，让模型用会话查询工具按 id 去查。
 * 这样做的好处是侧边会话不背原会话的上下文预算，也不会把原会话的思考/工具轨迹带进来；
 * 需要哪些上文由模型按问题自己检索。
 *
 * Host 侧负责三件浏览器半做不到的事：
 *
 * 1. **创建会话**：`sessionController.create({ workspaceId | cwd, agentPreset })`——沿用原会话
 *    的工作区与 Agent 预设；若原预设限制了工具（如 `chat` 只允许 `web_search` / `web_fetch`），
 *    则改用包含本插件会话查询工具的 `standard` 预设，连 `standard` 都不可用时 fail-closed 报错；
 * 2. **只读**：`permissionPresets.setPreset({ sessionId, preset: 'read-only' })`。
 *    **fail-closed**：只读切不上就把刚建的会话归档并报错，绝不留下一个可写的「临时」会话；
 * 3. **权限恢复**：「保留」后把会话切回原会话当时的预设（`restorePreset`）。
 *
 * 浏览器半通过 `lib/sideask/rpc.mjs` 的 `/dsh-session-enhance-sideask` 通道调用这些能力，
 * 并用 `probe` 决定是否注册侧边提问的界面（组件行被停用时界面自动收起）。
 *
 * ## 依赖与降级
 *
 * | 服务 | 用途 | 缺失时 |
 * |---|---|---|
 * | `sessions` / `sessionController` | 读原会话、创建侧边会话 | `create` 返回可读失败 |
 * | `permissionPresets` | 只读与恢复 | 只读切不上 → 归档新会话并报错（fail-closed） |
 * | `agentPresets` | 读原会话的预设、检查受限工具表与可用预设 | 省略预设（用部署默认），仍可用 |
 * | `workspaceRegistry` | 找回原会话的工作区 / 归档失败会话 | 退回原会话 cwd |
 *
 * @module dsh-session-enhance/lib/sideask/host
 */

import { BUILD } from '../build.mjs';
import { buildAskContext, buildAskPrompt, SIDEASK_SESSION_TOOLS } from './prompt.mjs';
import { createSideAskHandler, installSideAskChannel } from './rpc.mjs';

/** 注入到侧边会话系统上下文里的注册名（每会话唯一，disposer 随 agent 生命周期）。 */
export const SIDEASK_CONTEXT_NAME = 'dsh-session-enhance:side-ask-reference';

/**
 * 把「参考会话」写进侧边会话自己的系统上下文。
 *
 * 走 `agent.ctx`（该会话的 agent scope）：注册只影响这一个会话，disposer 随 agent 生命周期
 * 自动清理；systemPrompt 缺失时安静降级（预填提示词那条路径仍在），并把结果如实返回给
 * 浏览器半用于诊断。
 *
 * @param {object} request - 参数。
 * @param {any} request.agents - Agent 注册表（`get(id)`）。
 * @param {string} request.sessionId - 刚创建的侧边会话 id。
 * @param {string} request.parentSessionId - 参考会话 id。
 * @param {string} [request.parentTitle] - 参考会话标题。
 * @param {string} [request.locale] - 浏览器 locale id。
 * @returns {{ registered: boolean, reason?: string }} 注册结果。
 */
function registerAskContext({ agents, sessionId, parentSessionId, parentTitle, locale }) {
  const agent = agents?.get?.(sessionId);
  if (agent === undefined) return { registered: false, reason: 'AGENT_NOT_LIVE' };
  const agentCtx = agent.ctx;
  const systemPrompt = agentCtx?.systemPrompt;
  if (systemPrompt === undefined || systemPrompt === null || typeof systemPrompt.context !== 'function') {
    return { registered: false, reason: 'SYSTEM_PROMPT_UNAVAILABLE' };
  }
  const text = buildAskContext({ parentSessionId, parentTitle, locale });
  const register = () => systemPrompt.context({
    name: SIDEASK_CONTEXT_NAME,
    // 放在运行时上下文里比较靠后的位置：紧邻用户消息，模型最容易注意到。
    order: 900,
    required: true,
    interpolate: false,
    text,
  });
  try {
    if (typeof agentCtx.effect === 'function') {
      agentCtx.effect(register, 'dsh-session-enhance: side-ask reference context');
    } else {
      register();
    }
    return { registered: true };
  } catch (error) {
    return { registered: false, reason: String(error?.message ?? error) };
  }
}

/** 侧边会话默认的只读权限预设（DSH base bundle 内置）。 */
export const SIDEASK_READ_ONLY_PRESET = 'read-only';

/** 「保留」后恢复不出原预设时的兜底（base bundle 一定配置了它）。 */
export const SIDEASK_FALLBACK_PRESET = 'workspace-write';

/** 原会话 preset 不提供会话查询工具时，侧边会话改用的 Agent 预设。 */
export const SIDEASK_FALLBACK_AGENT_PRESET = 'standard';

/** 已知会把工具根限制为网页工具的 Agent 预设 id（rc.3 的 chat 预设）。 */
export const SIDEASK_RESTRICTED_AGENT_PRESETS = new Set(['chat']);

/**
 * 从一份 preset 文档里读出 `tool-registry-native` 的 `allow` 名单。
 *
 * 只用于识别「预设显式限制了工具表」的情况；解析不出来（没有 allow、非 YAML 文档、
 * 缺字段）时返回 null，调用方按「未限制」处理以免误伤自定义预设。
 *
 * @param {unknown} document - `agentPresets.readDocument()` 的 `content`。
 * @returns {string[] | null} 允许的工具名；没有显式 allow 名单时为 null。
 */
export function parseToolAllowList(document) {
  if (typeof document !== 'string' || !document.includes('tool-registry-native')) return null;
  const start = document.indexOf('tool-registry-native');
  const tail = document.slice(start);
  const match = /\ballow[ \t]*:[ \t]*([^\n]*)/u.exec(tail);
  if (match === null) return null;
  const inline = match[1].trim();
  if (inline.startsWith('[')) {
    const end = inline.indexOf(']');
    const inner = end >= 0 ? inline.slice(1, end) : inline.slice(1);
    return inner.split(',').map((item) => item.trim().replace(/^['"]|['"]$/gu, '')).filter(Boolean);
  }
  if (inline !== '') {
    return inline.split(/\s+/u).map((item) => item.replace(/^['"]|['"]$/gu, '')).filter(Boolean);
  }
  // 块状 YAML：allow: 下面紧跟缩进的 `- name` 条目。
  const items = [];
  let itemIndent = null;
  const rest = tail.slice(match.index + match[0].length);
  for (const line of rest.split(/\r?\n/u)) {
    const item = /^(\s*)-\s*(.+?)\s*$/u.exec(line);
    if (item !== null) {
      // `- id: next` 是下一个 YAML 条目，不是 allow 的工具名。
      if (/^[A-Za-z0-9_.-]+\s*:/u.test(item[2])) break;
      if (itemIndent !== null && item[1].length < itemIndent) break;
      itemIndent = item[1].length;
      items.push(item[2].replace(/^['"]|['"]$/gu, ''));
      continue;
    }
    if (line.trim() === '') continue;
    // 遇到下一个 `key:`（不是列表项）就停止，避免把后面别的名字算进来。
    if (/^\s*[A-Za-z0-9_-]+\s*:/u.test(line)) break;
  }
  return items.length > 0 ? items : null;
}

/**
 * 该 preset 是否会隐藏侧边提问点名的会话查询工具。
 *
 * @param {unknown} presetId - Agent 预设 id。
 * @param {unknown} [document] - preset 的声明文档（可选）。
 * @returns {boolean} 受限时 true。
 */
export function presetRestrictsSessionTools(presetId, document) {
  if (typeof presetId !== 'string' || presetId === '') return false;
  if (SIDEASK_RESTRICTED_AGENT_PRESETS.has(presetId)) return true;
  const allowed = parseToolAllowList(document);
  if (allowed === null) return false;
  return SIDEASK_SESSION_TOOLS.some((tool) => !allowed.includes(tool));
}

/**
 * 查一个 Agent 预设当前是否可用（已声明且未标 broken）。
 *
 * @param {any} agentPresets - `agentPresets` 服务。
 * @param {string} presetId - 预设 id。
 * @returns {Promise<boolean>} 可用时 true。
 */
async function isAgentPresetUsable(agentPresets, presetId) {
  if (typeof agentPresets?.list === 'function') {
    try {
      const rows = await agentPresets.list();
      if (Array.isArray(rows)) {
        const row = rows.find((item) => item?.id === presetId);
        return row !== undefined && (row.broken === undefined || row.broken === null || row.broken === '');
      }
    } catch {
      // 继续尝试 resolve；两个都失败按不可用处理。
    }
  }
  if (typeof agentPresets?.resolve === 'function') {
    try {
      const preset = await agentPresets.resolve(presetId);
      return preset !== undefined && preset !== null
        && (preset.broken === undefined || preset.broken === null || preset.broken === '');
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 为侧边会话挑一个 Agent 预设：普通预设沿用原会话；受限预设改用 standard；
 * standard 不可用时 fail-closed（不创建注定不可用的会话）。
 *
 * @param {{ parentAgentPreset?: string | null, agentPresets?: any }} options - 输入。
 * @returns {Promise<{ ok: true, agentPreset: string | undefined, fallback: boolean }
 *   | { ok: false, code: string, message: string }>} 结果。
 */
export async function resolveSideAskAgentPreset({ parentAgentPreset, agentPresets }) {
  if (typeof parentAgentPreset !== 'string' || parentAgentPreset.trim() === '') {
    return { ok: true, agentPreset: undefined, fallback: false };
  }
  let document;
  if (typeof agentPresets?.readDocument === 'function') {
    try {
      document = (await agentPresets.readDocument(parentAgentPreset))?.content;
    } catch {
      document = undefined;
    }
  }
  if (!presetRestrictsSessionTools(parentAgentPreset, document)) {
    return { ok: true, agentPreset: parentAgentPreset, fallback: false };
  }
  if (await isAgentPresetUsable(agentPresets, SIDEASK_FALLBACK_AGENT_PRESET)) {
    return { ok: true, agentPreset: SIDEASK_FALLBACK_AGENT_PRESET, fallback: true };
  }
  return {
    ok: false,
    code: 'PRESET_LACKS_SESSION_TOOLS',
    message:
      `原会话的 Agent 预设 "${parentAgentPreset}" 不提供会话查询工具，且当前部署没有可用的 `
      + `"${SIDEASK_FALLBACK_AGENT_PRESET}" 预设；请在标准模式的会话里发起侧边提问。`,
  };
}

/**
 * 失败的内部结果（由 RPC 层转成 `{ ok:false, error }` 信封）。
 *
 * @param {string} code - 稳定错误码。
 * @param {string} message - 人类可读说明。
 * @returns {{ ok: false, code: string, message: string }} 结果。
 */
function failure(code, message) {
  return { ok: false, code, message };
}

/**
 * 读一个活会话的标题（缺失/非字符串时返回 undefined）。
 *
 * @param {any} session - Host Session。
 * @returns {string | undefined} 标题。
 */
function titleOf(session) {
  const title = session?.header?.title;
  return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined;
}

/**
 * 创建侧边会话的控制器：持有「子会话 → 原会话 / 恢复预设」的进程内登记表。
 *
 * 登记表只活在 Host 进程里：重载后旧条目会丢，`restore` 会退回 catalog 的默认预设；
 * 侧边会话本身仍能正常工作（它的历史里有完整的询问提示词）。
 *
 * @param {object} services - 依赖服务。
 * @param {any} services.sessions - Host Session 存储（`get(id)`）。
 * @param {any} services.agents - Agent 注册表（`get(id)`，执行命令需要 Agent）。
 * @param {any} services.commands - 命令服务（`execute(agent, '/permission <preset>', [], signal)`）。
 * @param {any} services.sessionController - 会话控制器（`create(request)`）。
 * @param {any} services.permissionPresets - 权限预设服务（只读 `catalog()`；安装版没有 `setPreset`）。
 * @param {any} services.agentPresets - Agent 预设注册表（`presetForSession`）。
 * @param {any} services.workspaceRegistry - 工作区注册表（`list` / `archiveSession`）。
 * @returns {object} 控制器。
 */
export function createSideAskController({
  sessions, agents, commands, sessionController, permissionPresets, agentPresets, workspaceRegistry,
}) {
  /** @type {Map<string, { parentSessionId: string, restorePreset: string | null }>} */
  const registry = new Map();

  /**
   * 找到会话所属的工作区。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {any | undefined} 工作区实体。
   */
  function workspaceOf(sessionId) {
    try {
      const list = workspaceRegistry?.list?.() ?? [];
      return list.find(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId));
    } catch {
      return undefined;
    }
  }

  /**
   * 读会话的 Agent 预设（读不到就用默认）。
   *
   * @param {any} session - Host Session。
   * @returns {string | null} 预设 id。
   */
  function presetOf(session) {
    try {
      const preset = agentPresets?.presetForSession?.(session);
      return typeof preset === 'string' && preset !== '' ? preset : null;
    } catch {
      return null;
    }
  }

  /**
   * 把一个活会话切到某个权限预设。
   *
   * 安装版的 `permissionPresets` 服务**没有** `setPreset` 方法（只有 `catalog()`），
   * 官方切换当前会话的方式是执行斜杠命令 `/permission <preset>`（composer 的权限控件
   * 就是走 `session.command('/permission …')`）。Host 侧用 `commands.execute(agent, …)`
   * 走同一条命令，效果一致：命令内部同时写 sandbox 模式与 approval policy。
   *
   * @param {string} sessionId - 会话 id。
   * @param {string} preset - 预设 key。
   * @returns {Promise<{ ok: true, value: object } | { ok: false, code: string, message: string }>} 结果。
   */
  async function switchPreset(sessionId, preset) {
    try {
      const agent = agents?.get?.(sessionId);
      if (agent === undefined) {
        return failure('SESSION_NOT_LIVE', `session "${sessionId}" is not live in this Host`);
      }
      const controller = new AbortController();
      const execution = await commands.execute(agent, `/permission ${preset}`, [], controller.signal);
      if (execution === undefined) {
        return failure('PRESET_COMMAND_UNAVAILABLE', 'this Host offers no /permission command');
      }
      if (execution.result?.kind === 'error') {
        return failure('SET_PRESET_FAILED', String(execution.result.text ?? 'the /permission command failed'));
      }
      return { ok: true, value: { preset } };
    } catch (error) {
      return failure('SET_PRESET_FAILED', String(error?.message ?? error));
    }
  }

  /**
   * 读会话当前的权限预设（不是 Agent 预设）。
   *
   * `permissionPresets.current(session)` 是安装版提供的读法；`custom` / `auto` 或读不到时
   * 返回 null（调用方退回 catalog 默认）。注意别把它和 `agentPresets.presetForSession`
   * 混了：后者是 standard / cordis 这类**能力组合**，不是 read-only / workspace-write
   * 这类**权限预设**，用错会把 `/permission standard` 发给宿主并失败。
   *
   * @param {any} session - Host Session。
   * @returns {string | null} 权限预设 key。
   */
  function permissionOf(session) {
    try {
      const preset = permissionPresets?.current?.(session);
      if (typeof preset !== 'string' || preset === '' || preset === 'custom' || preset === 'auto') return null;
      return preset;
    } catch {
      return null;
    }
  }

  /**
   * 「保留」后要恢复的预设：登记表里的原预设 → catalog 默认值 → `workspace-write`。
   *
   * @param {string} sessionId - 侧边会话 id。
   * @returns {string} 预设 key。
   */
  function restorePresetFor(sessionId) {
    const entry = registry.get(sessionId);
    if (entry !== undefined && typeof entry.restorePreset === 'string' && entry.restorePreset !== '') {
      return entry.restorePreset;
    }
    try {
      const catalog = permissionPresets?.catalog?.();
      if (typeof catalog?.defaultPreset === 'string' && catalog.defaultPreset !== '') {
        return catalog.defaultPreset;
      }
    } catch { /* 退回固定值 */ }
    return SIDEASK_FALLBACK_PRESET;
  }

  return {
    /**
     * 为原会话创建一个新的只读侧边会话，并生成询问提示词。
     *
     * 失败时不会留下可写的临时会话：只读切不上就归档刚建的会话。
     *
     * @param {object} request - 创建参数。
     * @param {string} request.parentSessionId - 原会话 id。
     * @param {string} [request.quote] - 用户选中的原文。
     * @param {string} [request.locale] - 浏览器 locale id（决定提示词语言）。
     * @returns {Promise<{ ok: true, value: object } | { ok: false, code: string, message: string }>} 结果。
     */
    async create({ parentSessionId, quote, locale }) {
      const parent = sessions?.get?.(parentSessionId);
      if (parent === undefined) {
        return failure('SESSION_NOT_FOUND', `session "${parentSessionId}" is not live in this Host`);
      }
      const workspace = workspaceOf(parentSessionId);
      const cwd = typeof parent?.header?.cwd === 'string' ? parent.header.cwd : undefined;
      const parentAgentPreset = presetOf(parent);
      const resolvedPreset = await resolveSideAskAgentPreset({ parentAgentPreset, agentPresets });
      if (resolvedPreset.ok === false) {
        return failure(resolvedPreset.code, resolvedPreset.message);
      }
      const sideAskAgentPreset = resolvedPreset.agentPreset;
      // 权限预设与 Agent 预设是两套东西：这里记的是「保留后要恢复的权限」。
      const parentPermission = permissionOf(parent);
      let created;
      try {
        created = await sessionController.create({
          ...(workspace === undefined ? {} : { workspaceId: workspace.id }),
          ...(workspace === undefined && cwd !== undefined ? { cwd } : {}),
          ...(sideAskAgentPreset === undefined ? {} : { agentPreset: sideAskAgentPreset }),
        });
      } catch (error) {
        return failure('CREATE_FAILED', String(error?.message ?? error));
      }
      const sessionId = created?.sessionId;
      if (typeof sessionId !== 'string' || sessionId === '') {
        return failure('CREATE_FAILED', 'the Host returned no session id');
      }
      const readOnly = await switchPreset(sessionId, SIDEASK_READ_ONLY_PRESET);
      if (readOnly.ok === false) {
        // fail-closed：不留可写会话。
        try {
          await workspaceRegistry?.archiveSession?.(sessionId, { stopActivity: true });
        } catch { /* 归档失败也照旧返回错误：会话已建但只读未生效，调用方不应继续 */ }
        return failure('READ_ONLY_UNAVAILABLE', readOnly.message);
      }
      registry.set(sessionId, { parentSessionId, restorePreset: parentPermission });
      // **参考会话的本体来源**：Host 在该会话的 agent scope 里注册系统上下文。
      // 预填提示词只是「看得见」的那一份副本（走客户端 composer，标签正文没挂起来就会丢），
      // 这一份不依赖任何客户端渲染，模型每轮都能看到参考会话 id 与查询工具。
      const contextRegistered = registerAskContext({ agents, sessionId, parentSessionId, parentTitle: titleOf(parent), locale });
      const prompt = buildAskPrompt({
        parentSessionId,
        parentTitle: titleOf(parent),
        quote,
        locale,
      });
      return {
        ok: true,
        value: {
          sessionId,
          prompt,
          restorePreset: parentPermission,
          parentSessionId,
          parentTitle: titleOf(parent),
          contextRegistered,
        },
      };
    },

    /**
     * 切到指定权限预设（浏览器半「改回临时」时用只读）。
     *
     * @param {object} request - 参数。
     * @param {string} request.sessionId - 侧边会话 id。
     * @param {string} request.preset - 预设 key。
     * @returns {Promise<{ ok: true, value: object } | { ok: false, code: string, message: string }>} 结果。
     */
    async setPreset({ sessionId, preset }) {
      return switchPreset(sessionId, preset);
    },

    /**
     * 「保留」后恢复原会话当时的预设。
     *
     * @param {object} request - 参数。
     * @param {string} request.sessionId - 侧边会话 id。
     * @returns {Promise<{ ok: true, value: object } | { ok: false, code: string, message: string }>} 结果。
     */
    async restore({ sessionId }) {
      const preset = restorePresetFor(sessionId);
      const result = await switchPreset(sessionId, preset);
      if (result.ok === false) return result;
      return { ok: true, value: { preset } };
    },

    /**
     * 标签关闭后清理登记条目。
     *
     * @param {object} request - 参数。
     * @param {string} request.sessionId - 侧边会话 id。
     * @returns {{ forgotten: boolean }} 结果。
     */
    forget({ sessionId }) {
      return { forgotten: registry.delete(sessionId) };
    },

    /** 进程内登记表大小（诊断用）。 */
    get size() {
      return registry.size;
    },

    /** 清空登记表（组件卸载时）。 */
    dispose() {
      registry.clear();
    },
  };
}

/**
 * 挂载「侧边提问」组件：等服务就绪后装 RPC 通道。
 *
 * @param {object} ctx - Cordis 上下文（插件 scope）。
 * @returns {void}
 */
export function installSideAskComponent(ctx) {
  ctx.inject?.(
    ['sessions', 'agents', 'commands', 'sessionController', 'permissionPresets', 'agentPresets', 'workspaceRegistry'],
    (scope) => {
      const controller = createSideAskController({
        sessions: scope.sessions,
        agents: scope.agents,
        commands: scope.commands,
        sessionController: scope.sessionController,
        permissionPresets: scope.permissionPresets,
        agentPresets: scope.agentPresets,
        workspaceRegistry: scope.workspaceRegistry,
      });
      scope.effect?.(() => () => { controller.dispose(); }, 'dsh-session-enhance: side-ask registry');
      installSideAskChannel(scope, createSideAskHandler({ controller, build: BUILD }));
    },
  );
}
