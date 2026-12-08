/**
 * 压缩摘要请求的 `reasoningEffort` 修复（1.41.7）。
 *
 * ## 现象（2026-12-08 取证）
 *
 * 全库压缩事件里 `compaction/end.error` 有 322/412 是同一条：
 *
 * ```
 * 400 {"error":{"message":"Invalid option: expected one of \"off\"|\"low\"|\"medium\"|
 * \"high\"|\"xhigh\"|\"max\"","type":"invalid_request_error"}}
 * ```
 *
 * 只出现在 4 个会话、其中 2 个是 160/153 次的**无退避重试风暴**。对照同一会话的正常请求：
 * 正常回合的 `request/header.config` 明确带 `reasoningEffort:"max"` 且成功；而压缩摘要
 * 的两个入口（官方 `summarizeWithLlm` 与我们的分块摘要）都**没有传 `reasoningEffort`**。
 * 上游对“未带 reasoning effort”的请求返回这条 400（允许集合里也没有 DSH 的 `minimal`）。
 *
 * ## 修法
 *
 * 给所有 `purpose === 'compaction'` 的 `llm.stream()` 调用补一个**显式且可用的** effort：
 *
 * - 优先用会话当前模型选择里的 effort（正常请求正在用、且上游接受）；
 * - 取值是 `off` / 缺失 / 非法时退回 `low`（`off` 会被适配层翻译成“省略”，重新踩同一个坑）；
 * - 已经显式传了 effort 的调用一律不动（不覆盖调用方意图）。
 *
 * 单次摘要走官方 `summarizeWithLlm`，我们无法改它的参数，所以在服务层包一层
 * `llm.stream`；分块摘要（本插件自己的 `mapSummarySegment`）另外直接传值，两条路都覆盖。
 *
 * @module dsh-session-enhance/lib/compact/summary-effort
 */

/** DSH 认识的 thinking level（与 `llm-pi-ai` 的 THINKING_LEVELS 一致）。 */
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * 摘要请求在拿不到会话 effort 时的安全回退值。
 *
 * 不用 `off`：适配层把 `off` 翻译成“省略 reasoning”，而上游 400 的根因正是“省略”。
 */
export const SUMMARY_REASONING_FALLBACK = 'low';

/** 已包过 `stream` 的 llm 服务实例（避免重复包装）。 */
const patchedLlms = new WeakSet();

/**
 * 一个 agent 的摘要请求应使用的 reasoning effort。
 *
 * @param {any} agent - Agent（可缺省）。
 * @returns {string} effort（`low` / `max` / …）。
 */
export function summaryReasoningEffort(agent) {
  try {
    const effort = agent?.session?.requestHeader?.()?.config?.reasoningEffort;
    if (
      typeof effort === 'string'
      && effort !== ''
      && effort !== 'off'
      // 上游允许集合里没有 `minimal`（现场 400 的枚举就是 off|low|medium|high|xhigh|max）。
      && effort !== 'minimal'
      && THINKING_LEVELS.has(effort)
    ) {
      return effort;
    }
  } catch {
    // 会话已 dispose / header 不可读：走回退值。
  }
  return SUMMARY_REASONING_FALLBACK;
}

/**
 * 给一个 GenerateOptions 补摘要用的 reasoningEffort（已有值则原样返回）。
 *
 * @param {any} options - `llm.stream()` 的 options。
 * @param {any} agent - Agent（用于读会话当前 effort）。
 * @returns {any} 新 options（不修改入参）。
 */
export function withSummaryReasoning(options, agent) {
  if (options === null || typeof options !== 'object') return options;
  if (options.reasoningEffort !== undefined) return options;
  return { ...options, reasoningEffort: summaryReasoningEffort(agent) };
}

/**
 * 在 Host 的 `llm` 服务上安装“压缩请求补 effort”包装，返回卸载函数。
 *
 * 只对 `purpose === 'compaction'` 且未显式给 effort 的调用生效；其它请求（普通回合、
 * 标题生成等）完全不动。重复安装幂等；服务缺失 / 不可写时安静返回 no-op。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {{ logger?: any }} [deps] - 日志。
 * @returns {() => void} 卸载函数。
 */
export function installCompactionReasoningEffort(ctx, { logger } = {}) {
  let llm;
  try {
    llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined;
  } catch {
    return () => {};
  }
  if (llm === null || typeof llm !== 'object' || typeof llm.stream !== 'function') return () => {};
  if (patchedLlms.has(llm)) return () => {};

  const original = llm.stream;
  /**
   * 包装后的 `stream`：压缩用途且缺 effort 时补值。
   *
   * @param {any} options - GenerateOptions。
   * @param {...any} rest - 其余参数透传。
   * @returns {any} 原始 `stream` 的返回值。
   */
  const wrapped = function streamWithCompactionEffort(options, ...rest) {
    let next = options;
    if (
      options !== null
      && typeof options === 'object'
      && options.purpose === 'compaction'
      && options.reasoningEffort === undefined
    ) {
      let agent;
      try {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
        agent = typeof agents?.get === 'function' && typeof options.sessionId === 'string'
          ? agents.get(options.sessionId)
          : undefined;
      } catch {
        agent = undefined;
      }
      next = withSummaryReasoning(options, agent);
      try {
        logger?.debug?.(`[dsh-session-enhance/compact] compaction request without reasoningEffort; using "${next.reasoningEffort}"`);
      } catch {
        // 日志失败不影响请求。
      }
    }
    return original.call(this, next, ...rest);
  };

  try {
    llm.stream = wrapped;
  } catch {
    return () => {};
  }
  patchedLlms.add(llm);

  /** 恢复原始方法（只在仍是我们的包装时）。 */
  const restore = () => {
    try {
      if (llm.stream === wrapped) llm.stream = original;
    } catch {
      // 服务已释放：无需恢复。
    }
  };

  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => restore, 'dsh-session-enhance: compaction reasoning effort');
    }
  } catch {
    // 无 effect 的裸 ctx（测试）由调用方自己调 restore。
  }
  return restore;
}
