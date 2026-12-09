/**
 * 分级压缩（tiered compaction）的纯决策逻辑。
 *
 * ## 三级模型（对齐 Claude Code 的 auto-compact / microcompact / PTL 恢复）
 *
 * | 级 | 名称 | 动作 | 模型调用 | 触发（占有效窗口比例） |
 * |---|---|---|---|---|
 * | L1 | 微压缩 | 按需修剪超大工具结果（`pruneSession`） | 否 | ≥ `PRUNE_RATIO`（默认 0.60） |
 * | L2 | 深度压缩 | 「修剪 + 摘要较早历史」（`compaction.compactIfNeeded('pressure')`） | 是 | ≥ `COMPACT_RATIO`（默认 0.80） |
 * | L3 | 溢出恢复 | `compaction.compactIfNeeded('context-overflow')` 后重试请求 | 是 | 提供方返回 `CONTEXT_WINDOW_EXCEEDED` |
 *
 * ## 阈值公式与官方逐字一致
 *
 * 官方 `compaction-basic` 的阈值不是 `窗口 × 比例`，而是
 *
 * ```text
 * 消息预算   messageBudget  = contextWindow − reservedCompletionTokens
 * 压力预算   pressureBudget = messageBudget − headroomTokens（默认 65536）
 * 触发阈值   threshold      = min(contextWindow × thresholdRatio, pressureBudget)
 * ```
 *
 * 本模块照抄这个公式（`resolveCompactSpec`）。这不是洁癖：插件的守卫会让官方让路
 * （见 `host.mjs` 的 `inPluginCall`），所以插件**必须**复现官方的触发点，否则"接管"
 * 会悄悄把兜底阈值推后——小窗口（例如 128k 窗口 + 8k 预留）下官方 54k 就压，
 * 而只按 `窗口 × 0.8` 算要等到 96k。
 *
 * ## 批处理（一次性断点）
 *
 * 一次替换会让「从第一个被替换 token 起」的前缀缓存失效。因此：
 *
 * - L2 走官方 `compactIfNeeded('pressure')`：它先修剪**全部**可剪工具结果、再摘要最旧范围，
 *   两者在同一个事务里完成（一次 `compaction/start` … `compaction/end`，只换一次表层）。
 * - L1 由本插件按需修剪：**从新到旧**剪，压力降回阈值以下就停（见 `host.mjs` 的
 *   `pruneSelective`），避免把很早的节点也剪掉、把缓存断点推到最前面。
 *
 * @module dsh-session-enhance/lib/compact/tiers
 */

/** L1 微压缩的默认触发比例（占有效窗口）。 */
export const DEFAULT_PRUNE_RATIO = 0.6;

/**
 * L2 深度压缩的默认触发比例（占有效窗口）。
 *
 * 保持官方 0.8：压缩能不能成功取决于**摘要请求自身是否按预算裁剪**，而不是把阈值提前。
 * 1.33.0 起由 `resolveChunkBudget` / 单次预判保证「无论何时触发都不发超窗请求」。
 */
export const DEFAULT_COMPACT_RATIO = 0.8;

/**
 * 「上下文即将用尽」预警比例（占有效窗口）。
 *
 * 对齐 Claude Code 的多级预警：进入该区间后界面会提示「即将用尽、建议手动压缩」，
 * 但不会自动压缩（自动压缩由 L2 阈值决定）。
 */
export const DEFAULT_WARNING_RATIO = 0.9;

/**
 * 输出预留之外还要留出的压缩余量（与官方 `headroomTokens` 默认值一致）。
 *
 * 官方默认 65536：压缩本身要发一次摘要请求、替换后还要继续跑，所以不能贴着窗口上限压。
 */
export const DEFAULT_HEADROOM_TOKENS = 65_536;

/**
 * 压缩摘要自身的输出预留（1.43.0，对齐 Claude Code 的 `reservedTokensForSummary`）。
 *
 * 为什么必须从「压力预算」里扣掉：摘要请求本身也要输出（结构化 checkpoint），
 * 而官方 `compaction-basic` 的请求是「重放被压范围 + 指令」——被压范围在压力预算内
 * 不代表「摘要请求自己也装得下」。Claude Code 的做法是把
 * `min(模型最大输出, 20,000)`（p99.99 摘要输出 17,387 tokens）从窗口里扣掉再算阈值。
 *
 * 取 16,384：DSH 的 `compaction-basic` 默认 `maxTokens = headroomTokens = 65,536`
 * （已经够大），这里的下限只在部署把摘要输出配得很小 / 缺配置时兜底，避免
 * 「以为装得下、实际摘要请求自己超窗」。
 */
export const DEFAULT_SUMMARY_RESERVE_TOKENS = 16_384;

/** 摘要预留最多占窗口的比例（小窗口下不把压力预算吃光，1.43.0）。 */
export const SUMMARY_RESERVE_WINDOW_RATIO = 0.05;

/**
 * 计算某窗口下实际生效的摘要输出预留。
 *
 * `min(配置值, 窗口 × 5%)`：1M 窗口下是 16,384；128K 窗口下是 6,553——既给摘要留出
 * 输出空间，又不会让「扣完没预算」把阈值压到不合理的位置。
 *
 * @param {{ contextWindow?: unknown, summaryReserveTokens?: unknown }} input - 窗口与配置值。
 * @returns {number} 生效的预留 token 数（正整数）。
 */
export function summaryReserveFor({ contextWindow, summaryReserveTokens } = {}) {
  const configured =
    typeof summaryReserveTokens === 'number' && Number.isFinite(summaryReserveTokens) && summaryReserveTokens > 0
      ? Math.floor(summaryReserveTokens)
      : DEFAULT_SUMMARY_RESERVE_TOKENS;
  const window = Number(contextWindow);
  if (!Number.isFinite(window) || window <= 0) return configured;
  return Math.max(1, Math.min(configured, Math.floor(window * SUMMARY_RESERVE_WINDOW_RATIO)));
}

/** 连续自动压缩失败多少次后熔断（对齐 Claude Code 的 3 次熔断）。 */
export const DEFAULT_AUTO_FAILURE_LIMIT = 3;

/** L3 溢出恢复每个轮次最多重试次数（与官方 maxOverflowRetries 默认一致）。 */
export const DEFAULT_MAX_OVERFLOW_RETRIES = 1;

/** 三级标识。 */
export const TIER = Object.freeze({
  NONE: 'none',
  PRUNE: 'prune',
  COMPACT: 'compact',
  OVERFLOW: 'overflow',
});

/** 决策原因码：`get` RPC 与客户端用它回答「为什么这一轮没压」。 */
export const REASON = Object.freeze({
  /** 没有 tokenMeter 或测量失败。 */
  NO_MEASUREMENT: 'NO_MEASUREMENT',
  /** 拿不到上下文窗口（会话还没记录 request/context）。 */
  NO_WINDOW: 'NO_WINDOW',
  /** 窗口扣除预留与余量后没有压力预算（部署本身不可用）。 */
  NO_PRESSURE_BUDGET: 'NO_PRESSURE_BUDGET',
  /** 压力低于 L1 阈值。 */
  BELOW_PRUNE_RATIO: 'BELOW_PRUNE_RATIO',
  /** 自动压缩总开关关闭（官方接管主动压缩）。 */
  AUTO_OFF: 'AUTO_OFF',
  /** 找不到 toolResultPruner 服务。 */
  NO_PRUNER: 'NO_PRUNER',
  /** 找不到 compaction 服务。 */
  NO_COMPACTION: 'NO_COMPACTION',
  /** 连续失败达到上限，本轮暂停。 */
  BREAKER_OPEN: 'BREAKER_OPEN',
  /**
   * 1.40.0：压力未到"保命线"，把深度压缩**推迟到回合收尾**（`agent/turn-stopping`）。
   *
   * 现场（session-3ddd97d9，2026-12-04）：一次自动压缩在 `agent/pre-step` 里**同步阻塞 753 秒**
   * （12.5 分钟），期间用户消息进不来——表现为"卡住"。前 5 个回合只有 30–171 秒，
   * 说明不是整体退化，而是"压缩时机不对 + 单次太慢"。
   */
  DEFERRED_TO_TURN_STOPPING: 'DEFERRED_TO_TURN_STOPPING',
  /**
   * 1.40.0：本回合已经压缩过，达到"同一回合最多一次"的上限。
   *
   * 现场（同一会话 turn 88）：一个回合里连续压了 **3 次**（824s + 329s + 178s ≈ 22 分钟），
   * 每次都想"再压一点"，结果是回合被压缩吃满。第二次起一律留给下一回合。
   */
  COMPACT_LIMIT_PER_TURN: 'COMPACT_LIMIT_PER_TURN',
  /**
   * 1.42.0：确定性失败后的冷却期（同一会话短时间内不再自动重试）。
   *
   * 现场（session-333917ef，2026-12-09）：分段摘要确定性失败
   * （`segment summary hit the token cap with no text`），但熔断在 agent 空闲时被重置，
   * 于是每个回合都重新试一次：12 次尝试、10 次失败、累计 **72 分钟**（单次最长 33 分钟），
   * 用户看到的是"每回合都卡在压缩里，压缩又从来不会成功"。
   *
   * 确定性失败（非 429/503/连接/abort）短时间内重试没有意义，必须冷却；
   * 手动压缩不受这个闸门限制（用户仍可立刻自己试）。
   */
  COOLDOWN: 'COOLDOWN',
});

/**
 * 把一个值收敛成合法比例（0 < value ≤ 1），非法时回退。
 *
 * @param {unknown} value - 候选值。
 * @param {number} fallback - 回退值。
 * @returns {number} 合法比例。
 */
export function normalizeRatio(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) return fallback;
  return value;
}

/**
 * 计算有效上下文窗口：窗口减去输出预留。
 *
 * 这是「还能放多少输入」的上界，用于展示比例；**不用于**判定阈值（阈值见
 * `resolveTier`，那里还要再扣 `headroomTokens`）。
 *
 * @param {{ contextWindow?: unknown, maxTokens?: unknown }} input - 会话记录。
 * @returns {number | undefined} 有效窗口（正整数）；窗口缺失/非法时 undefined。
 */
export function effectiveWindow({ contextWindow, maxTokens } = {}) {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  const reserve =
    typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  // 预留吃掉整个窗口时保底 1，避免除零；这种部署本身已无法工作。
  return Math.max(1, Math.floor(contextWindow) - Math.floor(reserve));
}

/**
 * 计算压力预算：窗口减去输出预留、压缩余量、**摘要输出预留**（1.43.0）。
 *
 * 1.43.0：第三个扣减项对齐 Claude Code 的 `reservedTokensForSummary`——保证
 * 「摘要请求自身也装得下」，而不是等它超窗后再靠分块救。
 *
 * @param {{
 *   contextWindow?: unknown,
 *   maxTokens?: unknown,
 *   headroomTokens?: unknown,
 *   summaryReserveTokens?: unknown,
 * }} input - 会话记录、余量、摘要预留。
 * @returns {number | undefined} 压力预算；窗口缺失/非法时 undefined。
 */
export function pressureBudget({ contextWindow, maxTokens, headroomTokens, summaryReserveTokens } = {}) {
  const budget = effectiveWindow({ contextWindow, maxTokens });
  if (budget === undefined) return undefined;
  const headroom =
    typeof headroomTokens === 'number' && Number.isFinite(headroomTokens) && headroomTokens >= 0
      ? Math.floor(headroomTokens)
      : DEFAULT_HEADROOM_TOKENS;
  const summaryReserve = summaryReserveFor({ contextWindow, summaryReserveTokens });
  return budget - headroom - summaryReserve;
}

/**
 * 按官方公式算一个比例对应的触发阈值。
 *
 * `threshold = min(contextWindow × ratio, pressureBudget)`；预算为 1 时保底 1。
 *
 * @param {{ contextWindow: number, ratio: number, budget: number }} input - 窗口、比例、压力预算。
 * @returns {number} 触发阈值（正整数）。
 */
export function thresholdTokens({ contextWindow, ratio, budget }) {
  const byRatio = Math.floor(contextWindow * ratio);
  return Math.max(1, Math.min(byRatio, budget));
}

/**
 * 根据 token 用量与窗口决定这一轮该做哪一级。
 *
 * @param {{
 *   totalTokens?: unknown,
 *   contextWindow?: unknown,
 *   maxTokens?: unknown,
 *   headroomTokens?: unknown,
 *   summaryReserveTokens?: unknown,
 *   pruneRatio?: unknown,
 *   compactRatio?: unknown,
 * }} input - 测量结果、窗口信息与阈值。
 * @returns {{
 *   tier: string,
 *   reason: string | null,
 *   ratio: number | null,
 *   window: number | null,
 *   pruneRatio: number,
 *   compactRatio: number,
 *   pruneThresholdTokens: number | null,
 *   compactThresholdTokens: number | null,
 *   summaryReserveTokens: number,
 * }} 决策。
 */
export function resolveTier(input = {}) {
  const compactRatio = normalizeRatio(input.compactRatio, DEFAULT_COMPACT_RATIO);
  // L1 必须早于 L2：配置被写成 prune ≥ compact 时收敛到 compact，避免 L1 永不触发。
  const pruneRatio = Math.min(normalizeRatio(input.pruneRatio, DEFAULT_PRUNE_RATIO), compactRatio);
  const window = effectiveWindow({ contextWindow: input.contextWindow, maxTokens: input.maxTokens });
  const total = input.totalTokens;
  const summaryReserveTokens = summaryReserveFor({
    contextWindow: input.contextWindow,
    summaryReserveTokens: input.summaryReserveTokens,
  });
  const base = {
    pruneRatio,
    compactRatio,
    window: window ?? null,
    totalTokens: typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null,
    pruneThresholdTokens: null,
    compactThresholdTokens: null,
    summaryReserveTokens,
  };
  if (window === undefined) return { ...base, tier: TIER.NONE, reason: REASON.NO_WINDOW, ratio: null };
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) {
    return { ...base, tier: TIER.NONE, reason: REASON.NO_MEASUREMENT, ratio: null };
  }
  const budget = pressureBudget({
    contextWindow: input.contextWindow,
    maxTokens: input.maxTokens,
    headroomTokens: input.headroomTokens,
    summaryReserveTokens: input.summaryReserveTokens,
  });
  if (budget === undefined) return { ...base, tier: TIER.NONE, reason: REASON.NO_WINDOW, ratio: null };
  // 窗口扣掉输出预留与压缩余量后没有压力预算：官方在同样配置下抛
  // `TargetPressureConfigError`（只告警、不压缩）。这里对齐成「不压 + 给出原因」，
  // 而不是把阈值钳到 1 之后每轮都压。
  if (budget <= 0) return { ...base, tier: TIER.NONE, reason: REASON.NO_PRESSURE_BUDGET, ratio: null };
  const compactThresholdTokens = thresholdTokens({
    contextWindow: /** @type {number} */ (input.contextWindow),
    ratio: compactRatio,
    budget,
  });
  const pruneThresholdTokens = thresholdTokens({
    contextWindow: /** @type {number} */ (input.contextWindow),
    ratio: pruneRatio,
    budget,
  });
  const ratio = total / window;
  const withThresholds = { ...base, pruneThresholdTokens, compactThresholdTokens, ratio };
  if (total >= compactThresholdTokens) return { ...withThresholds, tier: TIER.COMPACT, reason: null };
  if (total >= pruneThresholdTokens) return { ...withThresholds, tier: TIER.PRUNE, reason: null };
  return { ...withThresholds, tier: TIER.NONE, reason: REASON.BELOW_PRUNE_RATIO };
}

/**
 * 把比例格式化成界面/日志用的百分比文本（保留一位小数）。
 *
 * @param {number | null | undefined} ratio - 比例。
 * @returns {string} 例如 `62.4%`；非法值返回 `—`。
 */
export function formatRatio(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}
