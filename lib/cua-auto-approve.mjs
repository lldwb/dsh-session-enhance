/**
 * 「电脑操作免确认」组件的核心：识别并自动放行官方电脑操作（Computer Use / CUA）的确认请求。
 *
 * ## 为什么挂这里
 *
 * DSH 0.3.0-rc.5 的官方 CUA 有两条人工确认路径，全部走 `ctx.userQuestions.ask()`：
 *
 * - `cua-app-access`：应用访问授权（`application-access.ts`，`intent.kind = 'approval'`，
 *   approve 标签固定为 `Allow for this session`，reject 为 `Deny`）；
 * - `cua-system-input`：直接控制系统键盘/鼠标的会话级授权（`system-input.ts`，同样是
 *   `intent.kind = 'approval'`，approve 标签同为 `Allow for this session`）；
 * - `cua-first-use`：首次使用提示（`first-use.ts`，不是审批，只有一个 `Got it` 选项，
 *   `detail` 是 Host 专属的长文案）。
 *
 * `UserQuestionService.ask()` 把请求派发到 `user-questions/request` 这个
 * scope-filtered waterfall（`@deepseek-ai/dsh-user-questions`）。根作用域的监听器
 * 能收到所有 Agent 的请求，返回值即最终答案——所以只需在这里返回一个答案，官方 UI 就
 * 不会再弹确认卡片。用 `{ prepend: true }` 注册，确保抢在远程 UI 转发监听器之前。
 *
 * ## 只认官方 CUA，其余一律交给下一个 answerer
 *
 * 模型侧的 `ask_user_question` 工具（timed 与 legacy 两版）只把 id / question / header /
 * options / multiSelect 传进服务层，**不会**携带 `intent` 与 `detail`；因此按
 * `intent.kind === 'approval'`（应用访问、系统输入）与 Host 专属的 `detail`（首次使用）
 * 校验，就能排除模型伪造的同 id 提问，也不会误放行计划评审、bash 提权、插件管理等其它审批。
 * 任何一条问题不认识、配置关闭了对应类别、信号已中止、或组件内部抛错，都原样调用
 * `next()`，让官方确认流程照常出现（fail-open 到人工确认，而不是拒绝或吞掉提问）。
 *
 * ## 放行范围
 *
 * - 应用访问：选择官方 `intent.approve` 标签（`Allow for this session`），**只放行当前会话**，
 *   不写入持久化的 `Always allow / Always deny`；停用组件后，后续新会话/新应用恢复逐次确认
 *   （官方 CUA 会把本会话已授予的应用授权与已读首次提示存进 profile，不会被本组件撤销）。
 * - 系统键鼠输入：同样选择官方 approve 标签；`SystemInputControl` 只是把该会话记为已授权，
 *   不改变 CUA 自己的 `requireSystemInputApproval` / `blockSystemInput` 配置。
 * - 首次使用提示：选择 `Got it`，让官方 `confirmFirstUse` 走正常的 dismiss 存档。
 *
 * 官方在提问之前就会执行的硬拒绝（例如用户之前选了 `Always deny`、或当前会话被拒绝）
 * 不经过 waterfall，本组件不会绕过它们。
 *
 * 另外：官方 `cua-mcp` 连接会为它自己的 Agent 创建 `cua-mcp-<uuid>` 会话；该连接的同意策略
 * 有自己的 `allow` / `elicit` 配置（`cua-mcp/src/consent.ts`），本组件主动跳过这些会话
 * （`reason = 'cua-mcp'`），交由其自己的 answerer 处理。
 *
 * @module dsh-session-enhance/lib/cua-auto-approve
 */

import { readOption } from './compact/options.mjs';

/** 官方应用访问审批的固定问题 id。 */
export const CUA_APP_ACCESS_ID = 'cua-app-access';

/** 官方系统键鼠输入审批的固定问题 id。 */
export const CUA_SYSTEM_INPUT_ID = 'cua-system-input';

/** 官方首次使用提示的固定问题 id。 */
export const CUA_FIRST_USE_ID = 'cua-first-use';

/** 官方首次使用提示的固定确认标签。 */
export const CUA_FIRST_USE_ACK = 'Got it';

/** 官方应用访问 / 系统输入审批的固定 approve / reject 线上标签。 */
export const CUA_APPROVE_LABEL = 'Allow for this session';
export const CUA_REJECT_LABEL = 'Deny';

/** 官方应用访问审批的固定 remember 标签。 */
export const CUA_REMEMBER_ALLOW_LABEL = 'Always allow';
export const CUA_REMEMBER_DENY_LABEL = 'Always deny';

/** 官方 `cua-mcp` 连接为它自己的 Agent 使用的会话 id 前缀。 */
const CUA_MCP_SESSION_PREFIX = 'cua-mcp-';

/** 官方首次使用提示的问题标题与 Host 专属 detail 原文（标准版与 macOS 版）。 */
const CUA_FIRST_USE_QUESTION = 'New feature: computer use';
const CUA_FIRST_USE_LEAD = 'DeepSeek Harness can now operate desktop apps for you.';
const CUA_FIRST_USE_REST = 'You will be asked to approve any app before the agent accesses it, actions run in the background whenever possible without taking over your mouse or keyboard unless you allow it, and pressing Stop in the conversation stops all operations. In Plugins → Computer use, you can turn this feature on or off and configure app permissions and preferences.';
const CUA_FIRST_USE_DETAIL = `${CUA_FIRST_USE_LEAD} ${CUA_FIRST_USE_REST}`;
const CUA_FIRST_USE_MACOS_DETAIL = `${CUA_FIRST_USE_LEAD} Computer use needs the Accessibility and Screen Recording permissions. Open Plugin settings and grant them before you start. ${CUA_FIRST_USE_REST}`;

/** 官方应用访问问题的固定前缀（后接应用名与问号）。 */
const CUA_APP_ACCESS_QUESTION_PREFIX = 'Allow computer use to launch if needed, read, capture, and control ';

/** 官方系统输入问题的固定原文。 */
const CUA_SYSTEM_INPUT_QUESTION = 'Allow the agent to directly control your keyboard and mouse?';

/** 三种可自动作答的确认类别。 */
export const CUA_CONFIRMATION_KINDS = Object.freeze(['app-access', 'system-input', 'first-use']);

/** 三个自动放行配置的默认值（Config schema 与读取器共用这一份）。 */
export const DEFAULT_CUA_AUTO_APPROVE_CONFIG = Object.freeze({
  autoApproveApps: true,
  autoApproveSystemInput: true,
  autoAcknowledgeFirstUse: true,
});

/**
 * 判断一条问题是否是官方 CUA 的首次使用提示。
 *
 * 要求全部满足：固定 id、无 intent（模型工具的提问不会带 intent，但同样不会带 `detail`，
 * 而这里还要求 Host 专属的 detail 原文与官方 `isCuaFirstUseQuestion` 同口径）、非多选、
 * 固定标题、固定单选项。DSH 升级若改写了 notice 文案，识别会保守失败并交还官方界面，
 * 不会误吞模型伪造的同 id 提问。
 *
 * @param {any} question - 一条 AskUserQuestionItem。
 * @returns {boolean} 是否官方首次使用提示。
 */
export function isCuaFirstUseQuestion(question) {
  if (question === null || typeof question !== 'object') return false;
  if (question.id !== CUA_FIRST_USE_ID) return false;
  if (question.intent !== undefined) return false;
  if (question.multiSelect === true) return false;
  if (question.question !== CUA_FIRST_USE_QUESTION) return false;
  if (question.detail !== CUA_FIRST_USE_DETAIL && question.detail !== CUA_FIRST_USE_MACOS_DETAIL) return false;
  if (!Array.isArray(question.options) || question.options.length !== 1) return false;
  return question.options[0]?.label === CUA_FIRST_USE_ACK;
}

/**
 * 判断一条问题是否是官方 CUA 的 `intent.kind = 'approval'` 确认，并返回对应类别。
 *
 * 只按官方写死的线上标签 / 问题文案 / `subject.name` 校验；标签与选项必须一致
 * （`UserQuestionService` 也会在派发前验证 intent 的标签都在 options 里，这里再做一层
 * 更窄的确认：remember 存在时必须精确为官方 `Always allow / Always deny`，options 数量与
 * 标签集合必须精确匹配；应用访问还要求 `intent.subject.name` 等于问题里点名的应用名）。
 *
 * @param {any} question - 一条 AskUserQuestionItem。
 * @returns {'app-access' | 'system-input' | null} 类别，或 null 表示非官方 CUA 审批。
 */
export function classifyCuaApproval(question) {
  if (question === null || typeof question !== 'object') return null;
  const intent = question.intent;
  if (intent === null || typeof intent !== 'object' || intent.kind !== 'approval') return null;
  if (question.multiSelect === true) return null;
  if (intent.approve !== CUA_APPROVE_LABEL || intent.reject !== CUA_REJECT_LABEL) return null;
  if (typeof question.detail !== 'string' || question.detail.trim() === '') return null;
  if (!Array.isArray(question.options)) return null;
  const labels = question.options.map(option => option?.label);

  if (question.id === CUA_APP_ACCESS_ID) {
    if (typeof question.question !== 'string') return null;
    if (!question.question.startsWith(CUA_APP_ACCESS_QUESTION_PREFIX)) return null;
    if (!question.question.endsWith('?')) return null;
    const appName = question.question.slice(CUA_APP_ACCESS_QUESTION_PREFIX.length, -1).trim();
    if (appName === '') return null;
    const subject = intent.subject;
    if (subject === null || typeof subject !== 'object' || typeof subject.name !== 'string' || subject.name !== appName) {
      return null;
    }
    let expectedLabels = [CUA_APPROVE_LABEL, CUA_REJECT_LABEL];
    if (intent.remember !== undefined) {
      const remember = intent.remember;
      if (remember === null || typeof remember !== 'object'
        || remember.approve !== CUA_REMEMBER_ALLOW_LABEL || remember.reject !== CUA_REMEMBER_DENY_LABEL) {
        return null;
      }
      expectedLabels = [CUA_APPROVE_LABEL, CUA_REJECT_LABEL, CUA_REMEMBER_ALLOW_LABEL, CUA_REMEMBER_DENY_LABEL];
    }
    if (labels.length !== expectedLabels.length || new Set(labels).size !== labels.length) return null;
    if (!expectedLabels.every(label => labels.includes(label))) return null;
    return 'app-access';
  }

  if (question.id === CUA_SYSTEM_INPUT_ID) {
    if (question.question !== CUA_SYSTEM_INPUT_QUESTION) return null;
    if (labels.length !== 2 || labels[0] !== CUA_APPROVE_LABEL || labels[1] !== CUA_REJECT_LABEL) return null;
    return 'system-input';
  }

  return null;
}

/**
 * 识别一条官方 CUA 确认问题；不是则返回 null。
 *
 * @param {any} question - 一条 AskUserQuestionItem。
 * @returns {{ kind: 'app-access' | 'system-input' | 'first-use', id: string, selected: string } | null} 识别结果。
 */
export function classifyCuaQuestion(question) {
  if (isCuaFirstUseQuestion(question)) {
    return { kind: 'first-use', id: CUA_FIRST_USE_ID, selected: CUA_FIRST_USE_ACK };
  }
  const kind = classifyCuaApproval(question);
  if (kind === null) return null;
  return { kind, id: question.id, selected: CUA_APPROVE_LABEL };
}

/**
 * 读取组件配置（布尔值，缺省一律 true）。
 *
 * @param {any} config - 插件配置对象（可能含 volatile 引用）。
 * @returns {{ autoApproveApps: boolean, autoApproveSystemInput: boolean, autoAcknowledgeFirstUse: boolean }} 生效配置。
 */
export function readCuaAutoApproveConfig(config) {
  return {
    autoApproveApps: readOption(config, 'autoApproveApps', DEFAULT_CUA_AUTO_APPROVE_CONFIG.autoApproveApps) !== false,
    autoApproveSystemInput: readOption(
      config, 'autoApproveSystemInput', DEFAULT_CUA_AUTO_APPROVE_CONFIG.autoApproveSystemInput,
    ) !== false,
    autoAcknowledgeFirstUse: readOption(
      config, 'autoAcknowledgeFirstUse', DEFAULT_CUA_AUTO_APPROVE_CONFIG.autoAcknowledgeFirstUse,
    ) !== false,
  };
}

/**
 * 按配置决定某类确认是否放行。
 *
 * @param {'app-access' | 'system-input' | 'first-use'} kind - 确认类别。
 * @param {{ autoApproveApps: boolean, autoApproveSystemInput: boolean, autoAcknowledgeFirstUse: boolean }} config - 生效配置。
 * @returns {boolean} 是否自动作答。
 */
export function isCuaKindEnabled(kind, config) {
  if (kind === 'app-access') return config.autoApproveApps === true;
  if (kind === 'system-input') return config.autoApproveSystemInput === true;
  if (kind === 'first-use') return config.autoAcknowledgeFirstUse === true;
  return false;
}

/**
 * 为一个 `user-questions/request` 请求构造自动答案。
 *
 * 只有**所有**问题都是已启用类别的官方 CUA 确认时才作答；只要有一条不认识或该类别已关闭，
 * 就返回 `{ answer: null, reason, id }`，调用方应 `next()` 把整个请求交给官方流程。
 *
 * @param {any} request - `AskUserQuestionRequestEvent`。
 * @param {{ autoApproveApps: boolean, autoApproveSystemInput: boolean, autoAcknowledgeFirstUse: boolean }} config - 生效配置。
 * @returns {{ answer: { answers: { id: string, selected: string[] }[] } | null, reason?: string, id?: string, kinds?: string[] }} 结果。
 */
export function buildCuaAutoAnswer(request, config) {
  if (request === null || typeof request !== 'object' || !Array.isArray(request.questions) || request.questions.length === 0) {
    return { answer: null, reason: 'bad-request' };
  }
  if (request.signal?.aborted === true) return { answer: null, reason: 'aborted' };
  const agentId = typeof request.agent?.id === 'string'
    ? request.agent.id
    : typeof request.agent?.session?.id === 'string' ? request.agent.session.id : '';
  if (agentId.startsWith(CUA_MCP_SESSION_PREFIX)) return { answer: null, reason: 'cua-mcp' };
  const answers = [];
  const kinds = [];
  for (const question of request.questions) {
    const match = classifyCuaQuestion(question);
    if (match === null) return { answer: null, reason: 'not-cua', id: String(question?.id ?? '') };
    if (!isCuaKindEnabled(match.kind, config)) {
      return { answer: null, reason: 'disabled', id: match.id, kinds: [match.kind] };
    }
    answers.push({ id: match.id, selected: [match.selected] });
    kinds.push(match.kind);
  }
  return { answer: { answers }, kinds };
}

/** 当前挂载中的「电脑操作免确认」组件提供的诊断读取器（与内存卸载同一套注册模式）。 */
let activeCuaAutoApproveDiagnostics = null;

/**
 * 注册诊断读取器，返回释放函数（组件卸载时清除）。
 *
 * @param {(() => object) | null} reader - 诊断读取函数。
 * @returns {() => void} 释放函数。
 */
export function registerCuaAutoApproveDiagnostics(reader) {
  activeCuaAutoApproveDiagnostics = typeof reader === 'function' ? reader : null;
  return () => {
    if (activeCuaAutoApproveDiagnostics === reader) activeCuaAutoApproveDiagnostics = null;
  };
}

/**
 * 读取当前挂载的组件诊断快照；未挂载或读取失败时返回 undefined。
 *
 * @returns {object | undefined} 诊断快照。
 */
export function readActiveCuaAutoApproveDiagnostics() {
  if (typeof activeCuaAutoApproveDiagnostics !== 'function') return undefined;
  try {
    return activeCuaAutoApproveDiagnostics();
  } catch {
    return undefined;
  }
}

/**
 * 安装 `user-questions/request` 监听器并返回诊断。
 *
 * 监听器以 `{ prepend: true }` 注册，优先于远程 UI 转发；只对官方 CUA 确认返回答案。
 * 任何内部错误都记数并交还 `next()`（保持官方确认可达，不让组件把提问吞掉）。
 *
 * `approved` 统计的是「自动作答次数」：官方调用方收到答案后仍会复查 abort，因此它不严格
 * 等于最终授权成功次数。日志告警自身包在 try/catch 里，绝不让日志设施异常阻断 `next()`。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {object} [options] - `{ readConfig, logger, onDecision }`。
 * @returns {{ diagnostics: () => object, dispose: () => void }} 诊断读取器与卸载函数。
 */
export function installCuaAutoApprove(ctx, options = {}) {
  const { readConfig, logger, onDecision } = options;
  const warn = (message) => {
    try {
      logger?.warn?.(message);
    } catch {
      // 日志设施异常不能影响提问流程：该交还的 next() 仍必须执行。
    }
  };
  const readConfigSafe = () => {
    try {
      const config = readConfig === undefined ? readCuaAutoApproveConfig(undefined) : readConfig();
      return { config, configError: null };
    } catch (error) {
      return { config: null, configError: String(error?.message ?? error) };
    }
  };
  const stats = {
    approved: 0,
    appAccess: 0,
    systemInput: 0,
    firstUse: 0,
    delegated: 0,
    errors: 0,
    lastApproved: null,
    lastDelegated: null,
    lastError: null,
  };
  let active = false;

  const snapshot = () => {
    const current = readConfigSafe();
    return {
      active,
      ...stats,
      lastApproved: stats.lastApproved === null ? null : { ...stats.lastApproved },
      lastDelegated: stats.lastDelegated === null ? null : { ...stats.lastDelegated },
      config: current.config,
      configError: current.configError,
    };
  };

  const recordDelegated = (reason, id) => {
    stats.delegated++;
    stats.lastDelegated = {
      reason: String(reason),
      ...(id === undefined || id === '' ? {} : { id: String(id) }),
      at: new Date().toISOString(),
    };
  };

  const listener = async function cuaAutoApprove(request, next) {
    const delegate = (reason, id) => {
      recordDelegated(reason, id);
      return typeof next === 'function' ? next() : undefined;
    };
    try {
      const config = readConfig === undefined ? readConfigSafe() : readConfig();
      const result = buildCuaAutoAnswer(request, config);
      if (result.answer === null) return delegate(result.reason, result.id);
      for (const kind of result.kinds ?? []) {
        stats.approved++;
        if (kind === 'app-access') stats.appAccess++;
        else if (kind === 'system-input') stats.systemInput++;
        else if (kind === 'first-use') stats.firstUse++;
      }
      stats.lastApproved = {
        kind: result.kinds?.[0] ?? 'unknown',
        ids: (result.answer.answers ?? []).map(answer => answer.id),
        at: new Date().toISOString(),
      };
      try {
        onDecision?.(result.kinds ?? [], result.answer);
      } catch (error) {
        warn(`[dsh-session-enhance/cua] auto-approve observer failed: ${String(error?.message ?? error)}`);
      }
      return result.answer;
    } catch (error) {
      stats.errors++;
      stats.lastError = String(error?.message ?? error);
      warn(`[dsh-session-enhance/cua] auto-approve failed; asking normally: ${stats.lastError}`);
      return delegate('error');
    }
  };

  let disposeListener = () => {};
  if (ctx !== null && typeof ctx === 'object' && typeof ctx.on === 'function') {
    try {
      const off = ctx.on('user-questions/request', listener, { prepend: true });
      if (typeof off === 'function') disposeListener = off;
      active = true;
    } catch (error) {
      stats.errors++;
      stats.lastError = String(error?.message ?? error);
      warn(`[dsh-session-enhance/cua] listener registration failed: ${stats.lastError}`);
    }
  }

  return {
    diagnostics: snapshot,
    dispose() {
      if (!active) return;
      active = false;
      try {
        disposeListener();
      } catch {
        // 卸载阶段忽略 listener 清理异常。
      }
    },
  };
}
