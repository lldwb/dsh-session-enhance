/**
 * 分级压缩（tiered compaction）的纯决策逻辑。
 *
 * ## 三级模型（对齐 Claude Code 的 auto-compact / microcompact / PTL 恢复）
 *
 * | 级 | 名称 | 动作 | 模型调用 | 触发（占模型窗口比例） |
 * |---|---|---|---|---|
 * | L1 | 微压缩 | 按需修剪超大工具结果（`pruneSession`） | 否 | ≥ `PRUNE_RATIO`（默认 0.60） |
 * | L2 | 深度压缩 | 「修剪 + 摘要较早历史」（`compaction.compactIfNeeded('pressure')`） | 是 | ≥ `COMPACT_RATIO`（默认 0.80） |
 * | L3 | 溢出恢复 | 官方 `compaction-basic` 的 `agent/request-finish` 监听（`CONTEXT_WINDOW_EXCEEDED` / 降额 `max-tokens`）+ llm-retry 协作；本插件只兜底被适配器误分类成其它 code 的超限文案 | 是 | 官方识别规范 code；插件兜底超限文案（仍仅 `error`，`aborted` 不重试） |
 *
 * ## 阈值公式对齐 DSH 0.4.0-rc.1 的官方 `compaction-basic`
 *
 * rc.1 官方默认与公式（`compaction-basic/src/config.ts`）：
 *
 * ```text
 * headroomTokens = 32768（默认；显式配置覆盖）
 * maxTokens      = 显式 maxTokens ?? 显式 headroomTokens ?? 65536
 * minSummaryTokens = min(16384, maxTokens)
 * retainTail     = false（默认）；retainRatio / retainTokens 只在 retainTail: true 时作为尾部保留预算
 * quoteRatio = 0.16 / quoteTokens = 32768（默认；仅 retainTail 为 false 时把近期对话引用进 checkpoint）
 * 压力预算   pressureBudget = contextWindow − headroomTokens      （不再扣输出预留）
 * 触发阈值   threshold      = floor(min(contextWindow × thresholdRatio, pressureBudget))
 * ```
 *
 * 本模块的 `resolveTier` 复现这一压力预算/阈值形态。`compactRatio`（默认 0.8）与
 * `pruneRatio`（默认 0.6）是**插件自有默认**：`autoCompact: true` 时插件在更早的 0.8
 * 接管主动压缩（官方默认 `thresholdRatio` 是 0.9），属于显式覆盖，不是官方默认值。
 * `autoCompact: false` 时交还官方，官方按自己的 0.9 阈值执行。headroom 读取引擎
 * `config.headroomTokens`（读不到才退回官方默认 32768），避免自定义 headroom 时
 * 插件独占模式与官方口径不一致。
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
 * L2 深度压缩的默认触发比例（占模型窗口）。
 *
 * **插件自有默认（显式覆盖）**：DSH 0.4.0-rc.1 官方 `compaction-basic` 的默认
 * `thresholdRatio` 是 0.9。插件在 `autoCompact: true` 时于 0.8 接管主动压缩，目的是
 * 更早触发、给分块摘要留时间；`autoCompact: false` 时由官方按 0.9 执行。
 * 压缩能否成功仍取决于摘要请求自身是否按预算裁剪（`resolveChunkBudget` / 单次预判）。
 */
export const DEFAULT_COMPACT_RATIO = 0.8;

/**
 * 「上下文即将用尽」预警比例（占模型窗口，插件自有 UI 预警口径，不是官方阈值）。
 *
 * 对齐 Claude Code 的多级预警：进入该区间后界面会提示「即将用尽、建议手动压缩」，
 * 但不会自动压缩（自动压缩由 L2 阈值决定）。
 */
export const DEFAULT_WARNING_RATIO = 0.9;

/**
 * 压缩余量的默认值（与 DSH 0.4.0-rc.1 官方 `headroomTokens` 默认值一致：32768）。
 *
 * 官方 rc.1 的压力预算 = 模型窗口 − headroomTokens，不再额外扣主请求输出预留；
 * 插件读得到引擎 `config.headroomTokens` 时以引擎配置为准，这里只是缺省回退。
 */
export const DEFAULT_HEADROOM_TOKENS = 32_768;

/**
 * 分块摘要预算里对「摘要输出预留」的下限（仅用于 `compactionBudget` 的分块
 * 窗口估算，**不参与**触发阈值）。
 *
 * rc.1 官方的 `minSummaryTokens = min(16384, maxTokens)`、`maxTokens` 缺省是 65536；
 * 官方摘要请求自身按 `fittedOutputCap` 收紧 `maxTokens` 并要求不低于
 * `minSummaryTokens`。插件分块预算在拿不到显式 `maxTokens` 时用这个下限保证
 * 分块请求也留出摘要输出空间。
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

/**
 * 插件自有自动压缩（`autoCompact: true`）连续失败多少次后熔断。
 *
 * 官方 rc.1 的 `maxPressureFailures`（默认 3）管的是官方自己的压力压缩路径
 * （`autoCompact: false` 时官方接管）；插件接管主动压力压缩时由本熔断约束，
 * 两者不叠加。
 */
export const DEFAULT_AUTO_FAILURE_LIMIT = 3;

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
 * 计算有效上下文窗口：模型窗口本身。
 *
 * DSH 0.4.0-rc.1 的官方 `compaction-basic` 不再从压力阈值里扣输出预留
 * （`reservedCompletionTokens` 现在只用于 `retainTail` 的 `retainRatio`），
 * 所以展示比例与判定阈值使用同一个窗口口径。
 *
 * @param {{ contextWindow?: unknown, maxTokens?: unknown }} input - 会话记录（`maxTokens` 保留兼容，不参与计算）。
 * @returns {number | undefined} 有效窗口（正整数）；窗口缺失/非法时 undefined。
 */
export function effectiveWindow({ contextWindow, maxTokens } = {}) {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  // 窗口本身至少留 1，避免调用方拿 0 做除数。
  return Math.max(1, Math.floor(contextWindow));
}

/**
 * 计算压力预算：模型窗口减去压缩余量（对齐 rc.1 官方 `compactPressure`）。
 *
 * `contextWindow − headroomTokens`，不再扣主请求输出预留，也不再扣摘要输出预留。
 * 返回值可能 ≤ 0（窗口小于余量），由 `resolveTier` 换成 `NO_PRESSURE_BUDGET`。
 *
 * @param {{
 *   contextWindow?: unknown,
 *   headroomTokens?: unknown,
 * }} input - 模型窗口与压缩余量。
 * @returns {number | undefined} 压力预算；窗口缺失/非法时 undefined。
 */
export function pressureBudget({ contextWindow, headroomTokens } = {}) {
  const window = effectiveWindow({ contextWindow });
  if (window === undefined) return undefined;
  const headroom =
    typeof headroomTokens === 'number' && Number.isFinite(headroomTokens) && headroomTokens >= 0
      ? Math.floor(headroomTokens)
      : DEFAULT_HEADROOM_TOKENS;
  return window - headroom;
}

/**
 * 按官方公式算一个比例对应的触发阈值。
 *
 * `threshold = floor(min(contextWindow × ratio, pressureBudget))`；预算为 1 时保底 1。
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
 * }} 决策。
 */
export function resolveTier(input = {}) {
  const compactRatio = normalizeRatio(input.compactRatio, DEFAULT_COMPACT_RATIO);
  // L1 必须早于 L2：配置被写成 prune ≥ compact 时收敛到 compact，避免 L1 永不触发。
  const pruneRatio = Math.min(normalizeRatio(input.pruneRatio, DEFAULT_PRUNE_RATIO), compactRatio);
  const window = effectiveWindow({ contextWindow: input.contextWindow, maxTokens: input.maxTokens });
  const total = input.totalTokens;
  const base = {
    pruneRatio,
    compactRatio,
    window: window ?? null,
    totalTokens: typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null,
    pruneThresholdTokens: null,
    compactThresholdTokens: null,
  };
  if (window === undefined) return { ...base, tier: TIER.NONE, reason: REASON.NO_WINDOW, ratio: null };
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) {
    return { ...base, tier: TIER.NONE, reason: REASON.NO_MEASUREMENT, ratio: null };
  }
  const budget = pressureBudget({
    contextWindow: input.contextWindow,
    headroomTokens: input.headroomTokens,
  });
  if (budget === undefined) return { ...base, tier: TIER.NONE, reason: REASON.NO_WINDOW, ratio: null };
  // 窗口扣掉压缩余量后没有压力预算：官方在同样配置下抛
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
