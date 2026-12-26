/**
 * 「会话增强」组件的 Host 半（Loader 行 `dsh-session-enhance`）。
 *
 * ## 它做什么
 *
 * 注册四个查询工具、一条上下文 RPC 通道，以及**分级上下文压缩**的自动驱动器：
 *
 * - `session_overview`：拿到会话 id 的**第一步**——一次日志读取给出「这是什么会话、多大、
 *   谁派的、任务是什么、最近在做什么」+ 会话树骨架，并告诉你下一步该用哪个工具。
 * - `session_lookup`：把整棵树的内容摘要一次读出来（含子会话、孙会话与祖先），
 *   适合中短会话或已确定要看全树时。
 * - `session_grep`：**在一个会话内部**按关键词检索（字面、大小写不敏感、多词 AND），
 *   返回 seq + 片段 + 翻页游标。官方 `session_event_search` 有工作区授权限制，
 *   本工具没有——用户粘来的任意会话 id 都能搜。
 * - `session_read`：按 seq 读原始日志窗口（含 log-only / shadowed 事件），或读尾部。
 * - 重启后需要冷恢复子智能体时，使用官方的 `list_agents` + `send_message`
 *   （`tool-subagent-control`）：前者列出含离线 `inactive` 子级的整棵树，后者向目标发消息时
 *   由官方 subagent 服务冷恢复它；本插件不再重复提供恢复工具。
 * - `/dsh-session-enhance-context`：官方「上下文已用」面板里的手动压缩动作。
 * - **分级自动压缩**（`lib/compact/host.mjs`）：`autoCompact` 打开时，在每次模型请求前
 *   按压力执行 L1 批量修剪工具结果（不调模型）/ L2 修剪+摘要（一次事务）/ L3 溢出恢复。
 *   `autoCompact` 默认关闭，可在「设置 → 插件 → 会话增强」里打开。
 * - **溢出恢复与分块摘要兜底**：L3 按「规范 code 或明确超限文案」识别上下文超限（真实日志里
 *   同一类失败有两种 code），并以 `prepend` 注册，抢在 `llm-retry` 等监听器之前；当压缩的
 *   摘要请求自身再超窗时（它等于被压缩历史的重放），`lib/compact/summarizer.mjs` 会转成
 *   纯文本分段摘要再汇总，避免整段压缩失败。两者都与 `autoCompact` 开关无关。
 *
 * 本文件同时是包根导出（`exports["."]`）：`dsh-session-enhance` 这个 specifier 解析到这里，
 * 于是单入口配置（只写一行 `dsh-session-enhance`）仍然有会话查询能力——两个组件真正
 * 合在一起的形态由 `cordis.patch.yml` 里的两行声明，而不是由包根隐式提供。
 *
 * ## 依赖
 *
 * | 服务 | 用途 | 缺失时 |
 * |---|---|---|
 * | `tools` | 注册工具 | 硬依赖（模块加载失败） |
 * | `sessionQuery` | 查会话与血缘 | 工具返回可读失败，不崩 |
 * | `tokenMeter` / `compaction` / `commands` / `toolResultPruner` | 上下文用量与压缩 | 对应能力降级（按钮置灰、自动压缩跳过该级） |
 * | `settings` | 设置页策略（自绘页） | 可选，缺失时仍可运行 |
 *
 * @module dsh-session-enhance
 */

import z from '@deepseek-ai/schemastery';

import { buildLookupTool } from './lib/tools/lookup.mjs';
import { buildOverviewTool } from './lib/tools/overview.mjs';
import { buildReadTool } from './lib/tools/read.mjs';
import { buildSearchTool } from './lib/tools/search.mjs';
import { BUILD } from './lib/build.mjs';
import { createContextHandler, installContextChannel, MANUAL_COMPACT_TIMEOUT_MS } from './lib/context/host.mjs';
import { createCompactionDriver, defaultCompactJournalPath, installEagerSummarizer } from './lib/compact/host.mjs';
import { installCompactionReasoningEffort } from './lib/compact/summary-effort.mjs';
import { readOption } from './lib/compact/options.mjs';
import {
  DEFAULT_KEEP_RECENT_MESSAGES,
  DEFAULT_TEXT_CHARS,
  DEFAULT_TOOL_CALL_ARG_CHARS,
  DEFAULT_TOOL_RESULT_CHARS,
} from './lib/compact/shape.mjs';
import {
  createTimeoutDiagnostics,
  FIRST_BYTE_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  installLlmTimeouts,
  normalizeFirstByteTimeoutMs,
  normalizeIdleTimeoutMs,
} from './lib/llm/timeouts.mjs';
import {
  readActiveMemoryHygieneDiagnostics,
  registerLegacyMemoryHygieneSwitch,
} from './lib/memory-hygiene.mjs';
import { readActiveCuaAutoApproveDiagnostics } from './lib/cua-auto-approve.mjs';

/** Cordis 插件名：与包根 specifier 同名。 */
export const name = 'dsh-session-enhance';

/** `tools` 是硬依赖：注册工具是这个组件的存在理由。 */
export const inject = ['tools'];

/**
 * 设置命名空间 = Loader 行 id（设置服务按行 id 投影 volatile 字段）。
 *
 * 客户端半在 `client.js` 里硬编码同一个字符串（浏览器包不能依赖 Host 包）。
 */
export const SETTINGS_NAMESPACE = name;

/**
 * 插件配置。
 *
 * - `autoCompact`：分级自动压缩总开关，**默认关闭**；volatile ⇒ 设置页保存后原地热更新，
 *   下一次 `agent/pre-step` 立即按新值执行，不需要重启。
 *   **5.3.0 起语义变了**：关闭 = 交还官方自动压缩（80% 兜底照常工作），而不是「什么都不压」。
 * - `pruneRatio`：L1 微压缩阈值（占有效窗口），默认 **0.6**；volatile。
 * - `compactRatio`：L2 深度压缩阈值，默认 **0.8**；volatile。
 *
 * 1.33.0：**不再用「提前压」来规避超窗**（用户要求：阈值不许前移，只优化压缩逻辑）。
 * 压缩在临界点失败的真正原因不是触发太晚，而是**摘要请求按构造要重放整个被压范围**——
 * 只要范围贴着窗口，这个请求自己就会超窗。正确修法是在请求侧按预算裁剪/分块（见
 * `lib/compact/summarizer.mjs` 的 `resolveChunkBudget` 与单次预判），而不是把触发点往前挪。
 *
 * 两个比例都会被收敛到合法区间（0,1]，且 `pruneRatio` 不允许 ≥ `compactRatio`
 * （否则 L1 永不触发）——收敛逻辑在 `lib/compact/tiers.mjs` 的 `resolveTier`。
 */
export const Config = z.object({
  autoCompact: z.boolean().default(false).volatile(),
  pruneRatio: z.number().default(0.6).volatile(),
  compactRatio: z.number().default(0.8).volatile(),
  // 1.41.4：手动压缩（面板「压缩」按钮）的墙钟上限。
  //
  // 现场（session-a112bb06，2026-12-07）：会话约 3.3M tokens（3 倍于 1M 窗口），
  // 面板压缩每次都在 300 秒被这个上限掐断（`compaction/end.error = "This operation was aborted"`，
  // 界面显示 `manual compaction timed out`），而分块摘要本身要跑十几分钟 ——
  // 于是用户连点 5 次、5 次都在同一秒数失败，会话一直卡在 400 超窗。
  //
  // 默认 30 分钟：足够 8-12 段分块摘要 + 退避重试跑完；仍可配置（60s–2h）。
  manualCompactTimeoutMs: z.number().default(1_800_000).volatile(),
  // 1.42.0：压缩摘要请求的 reasoning effort。
  //
  // 现场（session-9c876ab3，2026-12-09）：L2 深度压缩连续 5 次失败，error 都是
  // `segment summary hit the token cap with no text`，每次 2–6 分钟，手动压缩跑满
  // 1800 秒超时。根因是分段摘要**继承会话的 `reasoningEffort: "max"`**，而输出上限
  // 只有 8192 —— reasoning 先把预算吃光，正文为空。
  //
  // 因此默认 `low`：摘要任务是「压缩一段 transcript」，不需要深度推理；需要旧行为时
  // 显式配 `inherit`（仍然接受上游 400 的风险，见 lib/compact/summary-effort.mjs）。
  // 合法值：inherit / low / medium / high / xhigh / max（minimal 与 off 归一化为 low）。
  summaryReasoningEffort: z.string().default('low').volatile(),
  // 1.44.0：模型请求的两道流式超时（设置页「超时配置」区块，单位毫秒）。
  //
  // 现场（session-3d5ff59d）：sub2api 路由连续 6 次 `pi-ai stream idle timeout after
  // 300000ms`，每次空等 5 分钟、官方 llm-retry 重试后照旧，累计约 30 分钟。pi-ai 的
  // 5 分钟 idle 是按 provider 配置的（插件改不了），且只有「流中静默」一种形态；这里
  // 补两道更短、可热更新的闸：
  //
  // - `streamFirstByteTimeoutMs`：请求开始 → 第一个 chunk，默认 60 秒，范围 1–120 秒；
  // - `streamIdleTimeoutMs`：chunk 之间的最大间隔，默认 120 秒，范围 60–600 秒，0 = 关闭。
  //
  // 超时只中止**本次请求**并交回 `TIMEOUT` 失败，是否重试仍由官方 `llm-retry` 按路由的
  // `retryPolicy` 决定（见 `lib/llm/timeouts.mjs` 的模块注释）。
  streamFirstByteTimeoutMs: z.number().default(FIRST_BYTE_TIMEOUT_MS).volatile(),
  streamIdleTimeoutMs: z.number().default(IDLE_TIMEOUT_MS).volatile(),
  // 1.45.0：摘要输入瘦身（`lib/compact/shape.mjs`）。
  //
  // 压缩前把信息密度最低的两类内容降采样：tool result 正文与 tool-call `arguments`
  // （整份文件内容、整段脚本、构建日志）。它们原样进入摘要会挤占预算，把真正承载
  // 意图的对话文本挤出摘要范围（无关内容保留 + 关键上下文丢失）。
  //
  // 四个阈值都是「超过才降采样」，短内容完全不受影响；最近 `keepRecentMessages`
  // 条消息**永不瘦身**（当前回合的现场）。设 0 = 关闭该类内容的瘦身。
  summaryToolResultChars: z.number().default(DEFAULT_TOOL_RESULT_CHARS).volatile(),
  summaryToolCallArgChars: z.number().default(DEFAULT_TOOL_CALL_ARG_CHARS).volatile(),
  summaryTextChars: z.number().default(DEFAULT_TEXT_CHARS).volatile(),
  summaryKeepRecentMessages: z.number().default(DEFAULT_KEEP_RECENT_MESSAGES).volatile(),
  // 2.2.1：内存卸载已拆成独立组件「内存卸载」（memory/index.js，Loader 行
  // `dsh-session-enhance-memory`），启停以组件行为准；本字段仅为兼容旧 profile
  // 保留（不进入自绘设置页）：schemastery 会原样保留未知键而不报错，若直接删字段，
  // 旧配置 `memoryHygiene: false` 会被静默忽略，原本关掉巡检的用户升级后反而重新开启。
  // 这里仍接受该废弃键，通过 registerLegacyMemoryHygieneSwitch 让内存组件每轮读取。
  memoryHygiene: z.boolean().default(true).volatile(),
});

export { BUILD };

/**
 * 注册「会话增强」组件。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {any} [config] - 已解析的插件配置（`Config` 的实例）。
 * @returns {void}
 */
export function apply(ctx, config) {
  /** 每次读取都是最新值（volatile 字段是活引用，不是快照）。 */
  const readAutoCompact = () => readOption(config, 'autoCompact', false) === true;

  /** 两个阈值同样每次读最新值（设置页保存后热更新）。 */
  const readTierRatios = () => ({
    pruneRatio: readOption(config, 'pruneRatio', 0.6),
    compactRatio: readOption(config, 'compactRatio', 0.8),
  });

  // 2.2.1 兼容桥：旧 `memoryHygiene: false` 继续禁用「内存卸载」巡检，并提示改用组件行开关。
  let warnedLegacyMemoryHygiene = false;
  const readLegacyMemoryHygiene = () => {
    const enabled = readOption(config, 'memoryHygiene', true) !== false;
    if (!enabled && !warnedLegacyMemoryHygiene) {
      warnedLegacyMemoryHygiene = true;
      ctx.logger?.warn?.(
        '[dsh-session-enhance] 配置键 memoryHygiene=false 已废弃但仍生效（内存巡检被禁用）；'
          + '请改为停用「内存卸载」组件行（dsh-session-enhance-memory）',
      );
    }
    return enabled;
  };
  ctx.effect(
    () => registerLegacyMemoryHygieneSwitch(readLegacyMemoryHygiene),
    'dsh-session-enhance: legacy memoryHygiene compatibility',
  );

  const lookup = buildLookupTool(ctx);
  ctx.effect(() => ctx.tools.register(lookup), 'dsh-session-enhance: tool session_lookup');

  // 「先概括、再定向读」三件套：概览（1 次日志读取）/ 会话内检索 / 按位置读原文。
  // 它们都不受官方 session_event_* 的工作区授权限制，所以能读用户粘过来的任意会话 id。
  const overview = buildOverviewTool(ctx);
  ctx.effect(() => ctx.tools.register(overview), 'dsh-session-enhance: tool session_overview');
  const search = buildSearchTool(ctx);
  ctx.effect(() => ctx.tools.register(search), 'dsh-session-enhance: tool session_grep');
  const read = buildReadTool(ctx);
  ctx.effect(() => ctx.tools.register(read), 'dsh-session-enhance: tool session_read');

  // 分级自动压缩：L1 修剪 / L2 修剪+摘要 / L3 溢出恢复，全部由 autoCompact 控制。
  // 1.41.7：先给 Host 的 llm 服务装上「压缩请求补 reasoningEffort」包装——官方单次摘要
  // 不经过我们的分块入口，只能在服务层覆盖（详见 lib/compact/summary-effort.mjs）。
  // 1.42.0：effort 改为可配置（默认 low），不再一律继承会话的 max。
  installCompactionReasoningEffort(ctx, {
    logger: ctx.logger,
    readEffort: () => readOption(config, 'summaryReasoningEffort', 'low'),
  });
  // 1.44.0：模型请求两道流式超时（首字节 / 静默）。在适配器边界收紧、超时即取消请求；
  // 官方 llm-retry 仍按路由的 retryPolicy 决定是否重试。装在 compaction driver 之前，
  // 这样压缩摘要请求同样受约束（摘要调用也走 `ctx.llm.stream()`）。
  const readTimeoutPlan = () => ({
    firstByteMs: normalizeFirstByteTimeoutMs(
      readOption(config, 'streamFirstByteTimeoutMs', FIRST_BYTE_TIMEOUT_MS),
    ),
    idleMs: normalizeIdleTimeoutMs(readOption(config, 'streamIdleTimeoutMs', IDLE_TIMEOUT_MS)),
  });
  const timeoutDiagnostics = createTimeoutDiagnostics();
  const llmTimeouts = installLlmTimeouts(ctx, {
    logger: ctx.logger,
    readPlan: readTimeoutPlan,
    diagnostics: timeoutDiagnostics,
  });
  // 降级要显式：装不上 / 只能事件层兜底时必须让人看见，否则用户以为闸在、其实没在
  // （或无法提前取消底层请求）。启动日志同时带 mode，便于事后对版本。
  if (llmTimeouts.mode === 'event') {
    ctx.logger?.warn?.(
      '[dsh-session-enhance] llm stream timeouts degraded to llm/stream listener (llm.adapterStream missing): fail-fast works, but the underlying request is not cancelled early',
    );
  } else if (llmTimeouts.mode === 'none') {
    ctx.logger?.warn?.(
      '[dsh-session-enhance] llm stream timeouts are NOT installed (llm service unavailable and llm/stream listener missing): streamFirstByteTimeoutMs / streamIdleTimeoutMs will have no effect',
    );
  }
  /** `context/diag` 读取的超时快照（模式 + 生效值 + 计数/最近一次）。 */
  const readLlmTimeouts = () => ({
    mode: llmTimeouts.mode,
    ...readTimeoutPlan(),
    ...timeoutDiagnostics.snapshot(),
  });
  const driver = createCompactionDriver({
    ctx,
    readAutoCompact,
    readTierRatios,
    // 1.42.0：分块摘要的段 effort 同样走这个配置（默认 low；inherit 恢复旧行为）。
    readSummaryEffort: () => readOption(config, 'summaryReasoningEffort', 'low'),
    // 1.45.0：摘要输入瘦身阈值（volatile：设置页/profile patch 改了立即生效）。
    // `0` 表示关闭该类瘦身（driver 读到非正数时按 undefined 传给 shape，由 shape 决定
    // 是否降采样——这里显式把 0 映射成一个极大值，等价于「不截断」）。
    readShape: () => {
      const read = (key, fallback) => {
        const value = readOption(config, key, fallback);
        if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
        return value > 0 ? value : Number.MAX_SAFE_INTEGER;
      };
      return {
        toolResultChars: read('summaryToolResultChars', DEFAULT_TOOL_RESULT_CHARS),
        toolCallArgChars: read('summaryToolCallArgChars', DEFAULT_TOOL_CALL_ARG_CHARS),
        textChars: read('summaryTextChars', DEFAULT_TEXT_CHARS),
        keepRecentMessages: Math.max(0, Number(readOption(config, 'summaryKeepRecentMessages', DEFAULT_KEEP_RECENT_MESSAGES)) || 0),
      };
    },
    logger: ctx.logger,
    // 1.41.4：压缩诊断日志（低频率、带轮转；写盘失败自动禁用，不影响主流程）。
    journalPath: defaultCompactJournalPath(),
  });
  // 1.41.0：Host 平面的 compaction 引擎一就绪就装上分块摘要补丁（agent/created 覆盖
  // agent 可见的那一份）。这样新进程里直接输入 /compact（不经过 pre-step）也有分块兜底。
  installEagerSummarizer(ctx, driver, ctx.logger);
  ctx.effect(() => {
    const disposers = driver.attach();
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 卸载阶段的异常不影响其余清理。
        }
      }
    };
  }, 'dsh-session-enhance: tiered compaction driver');

  // 上下文用量 + 手动（分级）压缩：官方 ContextMeter 面板里的动作通过这条通道调压缩。
  // 通道挂在本行（第一行）而不是 share 行 —— 该子组件可能被单独停用，
  // 而「看上下文 / 压缩」与它无关。依赖均为软依赖。
  installContextChannel(ctx, createContextHandler({
    ctx,
    logger: ctx.logger,
    driver,
    // 1.41.4：手动压缩墙钟上限可配置（volatile：设置页/profile patch 改了立即生效）。
    readTimeoutMs: () => readOption(config, 'manualCompactTimeoutMs', MANUAL_COMPACT_TIMEOUT_MS),
    // 1.44.1：模型请求超时的模式 / 生效值 / 计数（`context/diag` 的 llmTimeouts 字段）。
    readLlmTimeouts,
    // 内存卸载组件挂载时提供诊断；组件停用/未挂载时返回 undefined（字段省略）。
    readMemoryHygiene: readActiveMemoryHygieneDiagnostics,
    // 电脑操作免确认组件挂载时提供诊断；组件停用/未挂载时返回 undefined（字段省略）。
    readCuaAutoApprove: readActiveCuaAutoApproveDiagnostics,
  }));

  // 设置页由浏览器半自绘（「设置 → 插件 → 会话增强」），关掉自动生成页避免双页。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (settingsCtx) => {
      settingsCtx.effect(
        () => settingsCtx.settings.configure({ auto: false }, ctx.fiber),
        'dsh-session-enhance: settings presentation policy',
      );
    });
  }

  ctx.logger?.info?.(
    `dsh-session-enhance: ready (4 tools + context rpc + tiered compaction + llm timeouts, build=${BUILD}, timeoutMode=${llmTimeouts.mode})`,
  );
}
