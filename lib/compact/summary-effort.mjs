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
 * - 已经显式传了 effort 的调用一律不动（不覆盖调用方意图）；但 DSH 0.4.0-rc.1 的
 *   官方 `summarizeWithLlm` 会把当前路由的 `reasoningEffort` 原样复制给同一路由的
 *   压缩请求——当选项的 provider/model/reasoningEffort 与当前会话请求头完全一致，
 *   且插件配置了显式档位（默认 `low`）时，按插件配置覆盖该复制值，保留「摘要默认
 *   low」的语义；配置 `inherit` 时保留路由值。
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

/**
 * 「跟随会话当前 effort」的配置值：保留 1.41.7 的行为。
 *
 * 默认**不是**它：会话 effort 常是 `max`，而摘要任务是「压缩一段 transcript」，
 * 不需要深度推理——继承 `max` 会让每次分段摘要都先做几分钟推理，还会把输出上限吃光
 * （详见 {@link planSummaryAttempts} 的现场说明）。
 */
export const SUMMARY_EFFORT_INHERIT = 'inherit';

/**
 * 摘要请求的默认 effort。
 *
 * `low` 是上游允许集合里**最低的非 off 值**（`off` 会被适配层翻译成省略 → 400），
 * 也是「摘要够用且快」的档位：真实现场（session-9c876ab3）从每次 2–6 分钟降到
 * 十秒级，并且不再把 8192 输出上限耗在 reasoning 上。
 */
export const DEFAULT_SUMMARY_EFFORT = SUMMARY_REASONING_FALLBACK;

/**
 * 段摘要的默认输出上限（与 `summarizer.mjs` 的 `DEFAULT_MAP_MAX_TOKENS` 同值）。
 *
 * 单独放在这里是为了让「输出上限不足 → 重试」的**纯决策**可以被单测覆盖。
 */
export const DEFAULT_SEGMENT_OUTPUT_TOKENS = 8_192;

/** 段摘要输出上限的重试天花板（一次响应最多要这么多 token）。 */
export const DEFAULT_SEGMENT_OUTPUT_CAP = 32_768;

/**
 * 把任意输入归一成合法的摘要 effort。
 *
 * - `inherit` 原样保留（由调用方决定“跟随会话”）；
 * - `minimal` → `low`（上游允许集合里没有 minimal）；
 * - `off` → `low`（`off` 会让适配层省略字段，重新踩 400 的坑）；
 * - 缺失 / 非法 → `low`。
 *
 * @param {unknown} value - 配置值。
 * @returns {string} 合法的 effort 或 `inherit`。
 */
export function normalizeSummaryEffort(value) {
  if (typeof value !== 'string') return DEFAULT_SUMMARY_EFFORT;
  const normalized = value.trim().toLowerCase();
  if (normalized === SUMMARY_EFFORT_INHERIT) return SUMMARY_EFFORT_INHERIT;
  if (normalized === 'minimal' || normalized === 'off') return SUMMARY_REASONING_FALLBACK;
  if (THINKING_LEVELS.has(normalized)) return normalized;
  return DEFAULT_SUMMARY_EFFORT;
}

/**
 * 解析「这次摘要调用该用哪个 effort」。
 *
 * 配置为 `inherit` 时读会话当前 effort（1.41.7 的行为）；否则用配置值。
 *
 * @param {any} agent - Agent（可缺省）。
 * @param {unknown} configured - 配置值（`summaryReasoningEffort`）。
 * @returns {string} 合法 effort。
 */
export function resolveSummaryEffort(agent, configured) {
  const normalized = normalizeSummaryEffort(configured);
  if (normalized === SUMMARY_EFFORT_INHERIT) return summaryReasoningEffort(agent);
  return normalized;
}

/**
 * 规划一次**段摘要**的输出尝试序列。
 *
 * ## 现场（session-9c876ab3，2026-12-09）
 *
 * L2 深度压缩连续 5 次失败，`compaction/end.error` 都是
 * `segment summary hit the token cap with no text`；每次耗时 2–6 分钟，
 * 手动压缩跑满 1800 秒超时。原因是分段摘要**继承会话的 `reasoningEffort: "max"`**，
 * 而输出上限只有 8192：reasoning 先把预算吃光，正文一个字符都不剩，
 * finish 是 `max-tokens` → 整次压缩判死（重试也无济于事，因为每次都会走到同一条路）。
 *
 * ## 策略
 *
 * 1. 第一次尝试就用调用方给的 effort（默认 `low`）；
 * 2. 若第一次因输出上限而**没有正文**，第二次自动降 effort 到 `low` 并放大输出上限
 *    （至少 16384，最多 {@link DEFAULT_SEGMENT_OUTPUT_CAP}）——覆盖“用户显式配置了
 *    `inherit`/高 effort”的部署；
 * 3. 最多两次：每次模型调用都可能是分钟级，不能无限放大等待。
 *
 * @param {{ effort?: unknown, maxTokens?: unknown, capMaxTokens?: unknown }} [input] - 参数。
 * @returns {Array<{ effort: string, maxTokens: number, reason: string }>} 尝试序列（长度 1–2）。
 */
export function planSummaryAttempts({ effort, maxTokens, capMaxTokens } = {}) {
  const initialEffort = normalizeSummaryEffort(effort);
  const initial = Math.max(
    1_024,
    Math.floor(typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0
      ? maxTokens
      : DEFAULT_SEGMENT_OUTPUT_TOKENS),
  );
  const cap = Math.max(
    initial,
    Math.floor(typeof capMaxTokens === 'number' && Number.isFinite(capMaxTokens) && capMaxTokens > 0
      ? capMaxTokens
      : DEFAULT_SEGMENT_OUTPUT_CAP),
  );
  const first = { effort: initialEffort === SUMMARY_EFFORT_INHERIT ? DEFAULT_SUMMARY_EFFORT : initialEffort, maxTokens: Math.min(initial, cap), reason: 'initial' };
  const retryTokens = Math.min(cap, Math.max(first.maxTokens * 2, 16_384));
  const retry = { effort: SUMMARY_REASONING_FALLBACK, maxTokens: retryTokens, reason: 'after-empty-output-cap' };
  if (retryTokens === first.maxTokens && retry.effort === first.effort) return [first];
  return [first, retry];
}

/**
 * 1.45.12：包装 `llm.stream` 的函数标记与模块实例令牌。
 *
 * Cordis 每次访问 service（`ctx.get('llm')`）都返回新的 Proxy，不能再用
 * `WeakSet.has(llm)` 按对象身份去重——插件每次 apply / HMR 都会再包一层，
 * 多次之后调用即 `RangeError: Maximum call stack size exceeded`
 * （同 `installAutoGuard` / `installChunkedSummarizer` 的 1.45.4/1.45.11 事故）。
 */
const STREAM_EFFORT_MARK = Symbol.for('dsh-session-enhance.compaction-stream-effort');

/** 包装所属的模块实例令牌（HMR 换模块后用于识别旧链）。 */
const STREAM_EFFORT_INSTANCE_MARK = Symbol.for('dsh-session-enhance.compaction-stream-effort-instance');

/** 本模块实例令牌。 */
const STREAM_EFFORT_INSTANCE = Object.freeze({ token: 'dsh-session-enhance/summary-effort' });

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
 * @param {any} agent - Agent（用于读会话当前 effort，仅 `inherit` 时使用）。
 * @param {unknown} [configured] - `summaryReasoningEffort` 配置值（默认 `low`）。
 * @returns {any} 新 options（不修改入参）。
 */
export function withSummaryReasoning(options, agent, configured) {
  if (options === null || typeof options !== 'object') return options;
  if (options.reasoningEffort !== undefined) return options;
  return { ...options, reasoningEffort: resolveSummaryEffort(agent, configured) };
}

/**
 * 读当前的 `summaryReasoningEffort` 配置（容错：读不到就用默认 `low`）。
 *
 * @param {() => unknown} [readEffort] - 读配置的回调。
 * @returns {string} 合法 effort（可能是 `inherit`）。
 */
function currentSummaryEffort(readEffort) {
  try {
    return normalizeSummaryEffort(typeof readEffort === 'function' ? readEffort() : undefined);
  } catch {
    return DEFAULT_SUMMARY_EFFORT;
  }
}

/**
 * 在 Host 的 `llm` 服务上安装“压缩请求补 effort”包装，返回卸载函数。
 *
 * 只对 `purpose === 'compaction'` 且未显式给 effort 的调用生效；其它请求（普通回合、
 * 标题生成等）完全不动。重复安装幂等；服务缺失 / 不可写时安静返回 no-op。
 *
 * `readEffort` 用于读取 `summaryReasoningEffort`：默认 `low`（摘要不需要深度推理，
 * 继承会话的 `max` 会把输出上限烧在 reasoning 上——见 {@link planSummaryAttempts}）。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {{ logger?: any, readEffort?: () => unknown }} [deps] - 日志与配置。
 * @returns {() => void} 卸载函数。
 */
export function installCompactionReasoningEffort(ctx, { logger, readEffort } = {}) {
  let llm;
  try {
    llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined;
  } catch {
    return () => {};
  }
  if (llm === null || typeof llm !== 'object') return () => {};
  let original = llm.stream;
  if (typeof original !== 'function') {
    try {
      logger?.warn?.('[dsh-session-enhance/compact] llm service has no stream(); summary reasoningEffort patch not installed');
    } catch {
      // 日志失败不影响激活。
    }
    return () => {};
  }

  // 1.45.12：HMR 自愈。旧模块实例留下的 wrapper 闭包仍指向旧的 ctx / 配置；
  // own property 一删回落到官方方法，再从干净状态装一层（标记仍会挡住重复包装）。
  const isOurPatch = typeof original?.name === 'string' && original.name === 'streamWithCompactionEffort';
  if (isOurPatch && original[STREAM_EFFORT_INSTANCE_MARK] !== STREAM_EFFORT_INSTANCE) {
    try {
      if (Reflect.deleteProperty(llm, 'stream')) {
        const restored = llm.stream;
        if (typeof restored === 'function' && restored !== original) {
          return installCompactionReasoningEffort(ctx, { logger, readEffort });
        }
      }
    } catch {
      // 删除失败时下面按标记判断，绝不叠在旧 wrapper 上。
    }
  }

  // 1.45.12：跨 Proxy 的函数标记去重（不能按 llm 对象身份）。
  if (original[STREAM_EFFORT_MARK] === true) return () => {};

  /**
   * 包装后的 `stream`：压缩用途缺 effort 时补值；rc.1 官方 `summarizeWithLlm` 会把
   * 路由档位原样复制给同一路由的压缩请求，若用户配置了显式档位（默认 `low`），
   * 对这种「与路由完全一致」的复制值按插件配置覆盖，保持 `low` 默认与 `inherit` 语义。
   *
   * @param {any} options - GenerateOptions。
   * @param {...any} rest - 其余参数透传。
   * @returns {any} 原始 `stream` 的返回值。
   */
  const wrapped = function streamWithCompactionEffort(options, ...rest) {
    let next = options;
    if (options !== null && typeof options === 'object' && options.purpose === 'compaction') {
      let agent;
      try {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
        agent = typeof agents?.get === 'function' && typeof options.sessionId === 'string'
          ? agents.get(options.sessionId)
          : undefined;
      } catch {
        agent = undefined;
      }
      const configured = currentSummaryEffort(readEffort);
      let copiedRoutedEffort = false;
      if (options.reasoningEffort !== undefined && agent !== undefined) {
        try {
          const routed = agent?.session?.requestHeader?.()?.config;
          copiedRoutedEffort = routed !== undefined
            && routed.provider === options.provider
            && routed.model === options.model
            && routed.reasoningEffort === options.reasoningEffort;
        } catch {
          copiedRoutedEffort = false;
        }
      }
      if (options.reasoningEffort === undefined) {
        next = withSummaryReasoning(options, agent, configured);
      } else if (configured !== SUMMARY_EFFORT_INHERIT && copiedRoutedEffort) {
        next = { ...options, reasoningEffort: configured };
      }
      if (next !== options) {
        try {
          logger?.debug?.(`[dsh-session-enhance/compact] compaction request reasoningEffort "${String(options.reasoningEffort)}" -> "${next.reasoningEffort}"`);
        } catch {
          // 日志失败不影响请求。
        }
      }
    }
    return original.call(this, next, ...rest);
  };
  wrapped[STREAM_EFFORT_MARK] = true;
  wrapped[STREAM_EFFORT_INSTANCE_MARK] = STREAM_EFFORT_INSTANCE;

  try {
    llm.stream = wrapped;
  } catch {
    return () => {};
  }

  /** 恢复原始方法（只在当前方法仍是本模块实例的包装时；Proxy 读取不能靠 `===`）。 */
  const restore = () => {
    try {
      const current = llm.stream;
      if (
        current?.[STREAM_EFFORT_MARK] === true
        && current?.[STREAM_EFFORT_INSTANCE_MARK] === STREAM_EFFORT_INSTANCE
      ) {
        llm.stream = original;
      }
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
