/**
 * 分级压缩的 Host 半驱动器。
 *
 * ## 它做什么
 *
 * 在 `agent/pre-step`（每一次模型请求发出之前）按上下文压力决定这一轮做哪一级压缩：
 *
 * 1. **L1 微压缩**：压力 ≥ `pruneRatio`（默认 0.60）时，调用官方
 *    `ctx.toolResultPruner.pruneSession(session)`，一趟扫描把**所有**超预算工具结果
 *    一起替换 —— 不调模型。
 * 2. **L2 深度压缩**：压力 ≥ `compactRatio`（默认 0.80）时，调用官方
 *    `ctx.compaction.compactIfNeeded(agent, 'pressure', signal)`：它先修剪全部可剪工具结果、
 *    再摘要最旧范围，两者在同一个压缩事务里完成 —— **一次批量提交只断一次前缀缓存**。
 * 3. **L3 溢出恢复**：提供方返回上下文超限（`CONTEXT_WINDOW_EXCEEDED`，或任何
 *    「请求超出模型窗口」文案的 400/413）时，调用
 *    `compactIfNeeded(agent, 'context-overflow', signal)`，表层真的前进过才返回
 *    `{ kind: 'retry' }` 让 agent loop 重试（每轮最多一次）。
 * 4. **分块摘要兜底**（`lib/compact/summarizer.mjs`）：官方摘要请求是「把被压缩范围
 *    整段重放一遍」，当会话自身已经贴/超窗口时它**按构造必然再超窗**（真实事故：
 *    `prompt contains 1048988 input tokens` vs `1048576` 窗口）。我们在 compaction
 *    引擎实例上包一层 `summarize`：预算内走官方单次；预算外、或单次仍超窗时，
 *    转成纯文本 transcript 分块摘要 → 汇总 → 交官方原 summarizer 做一次结构化总摘要。
 *    段内再超限就二分/截断，调用次数有上限，**失败绝不写半截摘要**。
 *
 *    另外两个真实事故里踩到的保护：单次摘要输入上限（`DEFAULT_SINGLE_SHOT_MAX_TOKENS`
 *    = 250K）——超过就直接分块，因为 2.1M 字符的单次请求会让官方路径抛
 *    `RangeError: Maximum call stack size exceeded`（已实证：同一份输入分块正常）；
 *    以及该错误的回退——单次抛 RangeError 时按「可回退」处理并**记住该会话**，
 *    后续直接分块，不再反复撞几秒钟。
 *
 * 5. **压力路径兜底**：插件判 COMPACT 但官方引擎因自身 `tokenMeter` 低估而返回 `null`
 *    （不写任何事件）时，只要提供方上报的 prompt 大小已越过阈值，就强制走
 *    `context-overflow` 路径（该路径不看阈值、保留最后一个节点，必然能选出范围）。
 *
 * 开关 `autoCompact` 默认关闭：关闭时 L1/L2 不跑，但 L3 溢出恢复与分块摘要兜底
 * 仍然生效（它们是「已经失败之后的修复」，不该被主动压缩开关关掉）。
 *
 * ## 为什么在 pre-step
 *
 * 这是「下一次请求发出前」最后一个可控点，也是官方 compaction-basic 自己的挂点
 * （`compaction-basic.js` 的 `_registerAutomaticCompaction`）。放在这里，L1 与 L2
 * 能在**同一个请求窗口**内完成，下一次请求看到的是最终表层 —— 只有一个缓存断点。
 *
 * ## 服务解析：优先 agent 自己的 preset 组合
 *
 * 标准模式下，`compaction` / `toolResultPruner` 由 preset 的隔离组提供（`isolate`），
 * 与 Host 层是不同实例。`agentPresets.serviceFor(agent, name)` 能拿到该 agent 绑定的
 * 那一份；拿不到时回退到 `agent.ctx.get(name)`，再回退到 Host 服务。
 *
 * ## 失败绝不冒泡
 *
 * 宿主 waterfall 不兜异常：listener 抛错会被 agent loop 的 catch 静默吞掉，导致整轮
 * 不发请求。所以这里所有路径都 try/catch，并且**永远** `return next()`。
 *
 * @module dsh-session-enhance/lib/compact/host
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_AUTO_FAILURE_LIMIT,
  DEFAULT_COMPACT_RATIO,
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_MAX_OVERFLOW_RETRIES,
  DEFAULT_PRUNE_RATIO,
  DEFAULT_SUMMARY_RESERVE_TOKENS,
  DEFAULT_WARNING_RATIO,
  REASON,
  TIER,
  effectiveWindow,
  formatRatio,
  resolveTier,
  summaryReserveFor,
} from './tiers.mjs';
import { describeFailure, isMaxTokensFailure, isOverflowFailure, isRecoverableSummaryFailure, isSessionReentryError, isStackOverflowError, isTimeoutFailure, isTransientUpstreamFailure, retryTransient, retryBackoffMs } from './overflow.mjs';
import { describeCompactionLock, inspectCompactionLock } from './lock.mjs';
import { DEFAULT_SUMMARY_EFFORT, normalizeSummaryEffort, planSummaryAttempts, resolveSummaryEffort } from './summary-effort.mjs';
import {
  chunkedSummarize,
  estimateSummaryInputTokens,
  estimateSummaryInputTokensSafe,
  decideSummaryPath,
  estimateToolsTokens,
  resolveChunkBudget,
} from './summarizer.mjs';
import { describeShape, shapeSummaryInput } from './shape.mjs';

/**
 * 1.45.4：分块摘要补丁的**全局**标记。
 *
 * 用 `Symbol.for`（跨模块实例共享）而不是对象身份：Cordis 的 service 每次属性访问都会返回
 * **新的** Proxy（`createTraceable` / `createShadowMethod`），所以 `WeakSet` 去重必然失效，
 * 同一条真实服务会被反复包 wrapper（真实事故见 `installChunkedSummarizer` 的注释）。
 */
const CHUNKED_SUMMARIZER_MARK = Symbol.for('dsh-session-enhance.chunked-summarizer');

/**
 * 1.45.6：安装令牌的键。
 *
 * `CHUNKED_SUMMARIZER_MARK` 只能回答「这个函数是不是本插件的补丁」，回答不了
 * 「是不是**当前这个模块实例**装的」。HMR 每次热载都会换一个模块实例，而旧实例装的
 * wrapper（以及它下面更旧的链）仍然挂在服务实例上。用模块级唯一对象区分：
 * 值 === 本模块的 `MODULE_INSTANCE` 才是同一实例；否则必须清链重装。
 */
const SUMMARIZER_INSTANCE_MARK = Symbol.for('dsh-session-enhance.chunked-summarizer-instance');

/**
 * 1.45.11：自动压缩仲裁器（`compactIfNeeded` wrapper）的全局标记与实例令牌。
 *
 * 与 `CHUNKED_SUMMARIZER_MARK` 同一个原因：Cordis 每次属性访问都返回新的 Proxy，
 * 用 `WeakSet` 按对象身份去重认不出同一条服务。`installAutoGuard` 在每次
 * `agent/pre-step` 都被调用，旧实现于是在每次 `agent/pre-step` 上再包一层
 * `guardedCompactIfNeeded`，几千步后调用 `compactIfNeeded` 就 `RangeError:
 * Maximum call stack size exceeded`（会话 7dc5a147 的自动压缩 L2/L3 全部秒败，
 * 上下文一路涨过 1M 触发 400）。`*_INSTANCE_MARK` 用于 HMR 换模块后识别并丢弃旧链。
 */
const AUTO_GUARD_MARK = Symbol.for('dsh-session-enhance.auto-compaction-guard');

/** 自动压缩仲裁器的安装模块实例令牌（与摘要 wrapper 共用模块级 `MODULE_INSTANCE`）。 */
const AUTO_GUARD_INSTANCE_MARK = Symbol.for('dsh-session-enhance.auto-compaction-guard-instance');

/** 本模块实例的令牌（模块级唯一对象；HMR 换模块就会换一个新对象）。 */
const MODULE_INSTANCE = Object.freeze({ token: 'dsh-session-enhance/compact' });

/**
 * 压缩日志（`compact-journal.jsonl`）单文件上限；超过就轮转成 `.1`（只保留一份备份）。
 *
 * 1.41.4：现场（session-a112bb06）连续 5 次手动压缩都在 300 秒被掐断、17 次超限重试
 * 里 L3 一次都没触发，而宿主日志不落盘 —— 事后**完全无法判断**卡在哪一步。
 * 这条日志只记录压缩生命周期（低频率），用来回答「当时发生了什么」。
 */
export const COMPACT_JOURNAL_MAX_BYTES = 512 * 1024;

/**
 * 默认压缩日志路径（`<DSH_HOME>/dsh-session-enhance/compact-journal.jsonl`）。
 *
 * 注意：不硬编码 `~/.dsh` —— 沙箱/自定义 DSH_HOME 下必须落到自己的 HOME 里，
 * 否则测试与沙箱会污染用户的真实目录。
 *
 * **测试期一律禁用**：`node --test` 会设 `NODE_TEST_CONTEXT`，而单测会直接
 * `apply(mockCtx)`；不拦的话测试会把假的 `attach` 写进用户真实的压缩日志
 * （1.41.5 实测：3 条 `autoCompact:false` 的伪记录混进了真实 journal，排障时会误导）。
 *
 * @returns {string | null} 路径；拿不到 HOME 或处于测试进程时 null（日志自动禁用）。
 */
export function defaultCompactJournalPath() {
  try {
    if (process.env.NODE_TEST_CONTEXT !== undefined) return null;
    const home = process.env.DSH_HOME;
    if (typeof home === 'string' && home !== '') {
      return join(home, 'dsh-session-enhance', 'compact-journal.jsonl');
    }
    return join(homedir(), '.dsh', 'dsh-session-enhance', 'compact-journal.jsonl');
  } catch {
    return null;
  }
}

/**
 * 建一个「绝不抛错」的 JSONL 追加器。
 *
 * 任何写盘异常都必须吞掉：日志是诊断辅助，不能影响压缩主流程。
 *
 * @param {string | null | undefined} path - 文件路径；空值 = 禁用。
 * @returns {{ write: (kind: string, data?: object) => void, path: string | null, enabled: () => boolean }} 写入器。
 */
function createJournal(path) {
  if (typeof path !== 'string' || path === '') {
    return { write() {}, path: null, enabled: () => false };
  }
  let disabled = false;
  return {
    path,
    enabled: () => !disabled,
    write(kind, data = {}) {
      if (disabled) return;
      try {
        mkdirSync(dirname(path), { recursive: true });
        try {
          if (statSync(path).size > COMPACT_JOURNAL_MAX_BYTES) renameSync(path, `${path}.1`);
        } catch {
          // 文件不存在/无权限：忽略，继续尝试追加。
        }
        appendFileSync(
          path,
          `${JSON.stringify({ ...data, t: new Date().toISOString(), kind })}\n`,
          'utf8',
        );
      } catch {
        // 一次失败后不再反复尝试（例如目录只读），避免每次压缩都付一次异常成本。
        disabled = true;
      }
    },
  };
}

/**
 * 压缩遇到「暂时性上游失败」（429 / 5xx / 连接错误）时的最多尝试次数。
 *
 * 为什么是 3：一次退避 0.8s、1.6s，总追加等待约 2.4 秒——足够跨过常见的限流窗口，
 * 又不会让用户觉得「点了压缩没反应」。上下文超限与 abort 不走这条路径。
 */
export const TRANSIENT_RETRY_ATTEMPTS = 3;

/**
 * 「慢失败」阈值（1.38.0，默认 5 秒）。
 *
 * 只对**快速失败**（立即返回的 429/503，典型几百毫秒）做退避重试；一次尝试已经耗掉
 * 超过这个时间才失败的，说明上游在挂或半死，再重试只会把 6 分钟变 18 分钟，所以直接抛出。
 */
export const SLOW_FAILURE_MS = 5_000;

/**
 * 摘要调用命中「暂时性上游失败」时的最多尝试次数（快速失败）。
 *
 * 为什么必须补这一层：`llm-retry` 只挂在 agent loop 的 `agent/request-error` 上，
 * 压缩摘要走的是引擎内独立的 `ctx.llm.stream()`，**不经过 agent loop** —— 也就是说
 * 摘要的一次 429/503 在补丁前没有任何重试（现场：手动 `/compact` 唯一一次摘要请求
 * 121 秒后拿 503，整次压缩判死）。
 *
 * 取 3：0.8s + 1.6s 退避，总追加等待约 2.4 秒，足以跨过常见限流窗口，
 * 又不会让手动压缩「点了没反应」太久。
 */
export const SUMMARY_TRANSIENT_RETRY_ATTEMPTS = 3;

/**
 * 慢失败（一次调用 ≥ {@link SLOW_FAILURE_MS}）时的最多尝试次数。
 *
 * 只给一次重试：现场那次 503 前面的调用已经耗掉 2 分钟，重试会翻倍等待；
 * 但完全不重试等于把「一个迟到的暂时性错误」当终局，所以给第二次机会。
 */
export const SUMMARY_SLOW_RETRY_ATTEMPTS = 2;

/**
 * 1.40.0：`agent/pre-step` 阶段把**深度压缩推迟到回合收尾**的压力阈值（窗口占比）。
 *
 * 现场（session-3ddd97d9，2026-12-04）：一次自动压缩在 pre-step **同步阻塞 753 秒**，
 * 期间用户消息进不来。而 pre-step 的压缩是"为了这次请求不超限"，只有**快接近窗口上限**时
 * 才真的必须当场压；其余情况完全可以等这一轮收尾后再压（`agent/turn-stopping` 有空闲窗口）。
 *
 * 取 0.9：与 warningRatio 同档——越过它就是"这次请求真有溢出风险"，不再推迟。
 */
export const DEFER_COMPACT_RATIO = 0.9;

/**
 * 1.40.0：**同一回合最多压缩几次**。
 *
 * 现场（同一会话 turn 88）：一个回合里连压 3 次（824s + 329s + 178s ≈ 22 分钟），
 * 每次都因为"压完还高于阈值"再来一次，把整个回合吃掉。第二次起一律留给下一回合。
 */
export const MAX_COMPACT_PER_TURN = 1;

/**
 * 1.42.0：**确定性失败后的冷却期**（同一会话在冷却期内不再自动重试）。
 *
 * 现场（session-333917ef，2026-12-09）：分块摘要确定性失败
 * （`segment summary hit the token cap with no text`），而熔断状态在 agent 空闲
 * （`agent/status` → idle）时被重置，于是每个回合都重新试一次：
 * 16:30–20:05 之间共 12 次尝试、10 次失败，累计 **72 分钟**（单次 108–1968 秒）。
 * 用户看到的是「每个回合都卡在压缩里，而压缩从来不会成功」。
 *
 * 取 15 分钟：确定性失败（输出上限/栈溢出/协议错误）短时间内重试没有意义；
 * 15 分钟足够环境变化（用户改配置、切模型、手动压缩）发生。手动压缩不受该闸门限制。
 */
export const DETERMINISTIC_FAILURE_COOLDOWN_MS = 15 * 60_000;

/** 溢出错误码：与官方 compaction-basic 使用同一个常量值。 */
export const CONTEXT_WINDOW_EXCEEDED = 'CONTEXT_WINDOW_EXCEEDED';

/**
 * 取一个 Host 服务（软取，任何异常都当成缺失）。
 *
 * @param {any} ctx - 插件上下文。
 * @param {string} name - 服务名。
 * @returns {any} 服务或 undefined。
 */
function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name);
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

/**
 * 取指挥链分层压缩策略（1.32.0，来自 `dsh-commander-mode` 的 `commanderCompaction` 服务）。
 *
 * 为什么用 `agentService` 而不是 `ctx.get`：指挥者模式的每一层行都挂在 preset 里，
 * 服务按 preset 作用域提供，Host 平面的 `ctx.get` 看不到。`agentService` 会先问
 * `agentPresets.serviceFor`，正是同一条解析路径。
 *
 * 拿不到（没装指挥官插件 / 不是指挥官模式 / 该层不提供）时返回 undefined，
 * 调用方回落到用户配置的全局比例——两个插件互不依赖。
 *
 * @param {any} ctx - 插件上下文。
 * @param {any} agent - Agent。
 * @returns {{ level?: string, label?: string, pruneRatio?: number, compactRatio?: number, warningRatio?: number, summaryFocus?: string, keepNotes?: string } | undefined} 策略。
 */
function commanderPolicyFor(ctx, agent) {
  try {
    if (agent === undefined || agent === null) return undefined;
    const service = agentService(ctx, agent, 'commanderCompaction');
    if (service === undefined || service === null) return undefined;
    if (typeof service.policyFor !== 'function') return undefined;
    const policy = service.policyFor(agent);
    if (policy === null || typeof policy !== 'object') return undefined;
    return policy;
  } catch {
    return undefined;
  }
}

/**
 * 取某个 agent 视角下的服务：优先它绑定的 preset 隔离组，其次 agent.ctx，最后 Host。
 *
 * @param {any} ctx - 插件上下文。
 * @param {any} agent - Agent。
 * @param {string} name - 服务名。
 * @returns {any} 服务或 undefined。
 */
function agentService(ctx, agent, name) {
  const presets = serviceOf(ctx, 'agentPresets');
  if (typeof presets?.serviceFor === 'function') {
    try {
      const scoped = presets.serviceFor(agent, name);
      if (scoped !== undefined && scoped !== null) return scoped;
    } catch {
      // 回退到下面的路径。
    }
  }
  try {
    const scoped = agent?.ctx?.get?.(name);
    if (scoped !== undefined && scoped !== null) return scoped;
  } catch {
    // 回退到 Host。
  }
  return serviceOf(ctx, name);
}

/** 已就「拿不到 compaction 引擎」告警过的 agent（每 agent 一次，避免每步刷屏）。 */
const engineMissingWarned = new WeakSet();

/**
 * 1.41.0：取某个 agent 可用的 compaction 引擎，**多条解析路径都试**。
 *
 * 为什么需要兜底：`agentService` 依赖 `agentPresets.serviceFor(agent,'compaction')`
 * 与 `agent.ctx.get('compaction')`。在 preset 组合里（指挥者模式把 compaction-basic
 * 声明成 preset 子行），这两条路径都依赖运行时的作用域解析；一旦都拿不到，
 * 插件原来会**静默 return**——溢出恢复与自动压缩一起失效，且没有任何痕迹。
 *
 * 顺序：preset 隔离组 → agent 自己的 ctx → Host 平面（全局行）。
 * 都拿不到时按 agent 告警一次（诊断用），返回 undefined。
 *
 * @param {any} ctx - 插件上下文。
 * @param {any} agent - Agent。
 * @param {(level: string, message: string) => void} [log] - 日志函数（工厂内传入）。
 * @returns {any} compaction 引擎或 undefined。
 */
export function engineFor(ctx, agent, log = () => {}) {
  const candidates = [];
  try {
    const presets = serviceOf(ctx, 'agentPresets');
    if (typeof presets?.serviceFor === 'function') candidates.push(presets.serviceFor(agent, 'compaction'));  } catch {
    // 继续尝试其它路径。
  }
  try {
    candidates.push(agent?.ctx?.get?.('compaction'));
  } catch {
    // 继续尝试 Host 平面。
  }
  candidates.push(serviceOf(ctx, 'compaction'));
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  if (agent !== undefined && agent !== null && !engineMissingWarned.has(agent)) {
    engineMissingWarned.add(agent);
    log(
      'warn',
      '[dsh-session-enhance/compact] no compaction service resolvable for this agent '
        + '(agentPresets.serviceFor / agent.ctx.get / host ctx.get all returned nothing); '
        + 'tiered compaction and overflow recovery cannot run for this session',
    );
  }
  return undefined;
}

/**
 * 1.41.4：某条引擎解析路径的诊断描述（失败时写进压缩日志，定位「为什么拿不到引擎」）。
 *
 * @param {any} ctx - 插件上下文。
 * @param {any} agent - Agent。
 * @returns {Array<{ path: string, found: boolean, type: string }>} 每条路径的结果。
 */
export function describeEngineCandidates(ctx, agent) {
  const describe = (value) => (value === undefined || value === null
    ? { found: false, type: 'undefined' }
    : { found: true, type: typeof value });

  const out = [];
  let presets;
  try {
    presets = serviceOf(ctx, 'agentPresets');
  } catch {
    presets = undefined;
  }
  try {
    const scoped = typeof presets?.serviceFor === 'function' ? presets.serviceFor(agent, 'compaction') : undefined;
    out.push({ path: 'agentPresets.serviceFor', ...describe(scoped) });
  } catch (error) {
    out.push({ path: 'agentPresets.serviceFor', found: false, type: `threw: ${messageOf(error).slice(0, 80)}` });
  }
  try {
    out.push({ path: 'agent.ctx.get', ...describe(agent?.ctx?.get?.('compaction')) });
  } catch (error) {
    out.push({ path: 'agent.ctx.get', found: false, type: `threw: ${messageOf(error).slice(0, 80)}` });
  }
  try {
    out.push({ path: 'host ctx.get', ...describe(serviceOf(ctx, 'compaction')) });
  } catch (error) {
    out.push({ path: 'host ctx.get', found: false, type: `threw: ${messageOf(error).slice(0, 80)}` });
  }
  out.push({ path: 'hasAgentPresets', found: typeof presets?.serviceFor === 'function', type: typeof presets });
  return out;
}

/**
 * 把异常转成一行可读文本。
 *
 * @param {unknown} error - 异常。
 * @returns {string} 文本。
 */
function messageOf(error) {
  if (error === null || error === undefined) return 'unknown error';
  if (typeof error === 'object' && typeof /** @type {any} */ (error).message === 'string') {
    return /** @type {any} */ (error).message;
  }
  return String(error);
}

/**
 * 安全读取 agent 的会话 id（压缩日志归因用）。
 *
 * @param {any} agent - Agent（可缺省）。
 * @returns {string | null} 会话 id；读不到返回 null。
 */
function sessionIdOf(agent) {
  try {
    const id = agent?.session?.id;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

/**
 * 深冻结一个值（与官方 `freezeMessage` 等价：`deepFreeze(structuredClone(x))`）。
 *
 * 这里不复用 `@deepseek-ai/dsh-llm` 的 `freezeMessage`：profile 里的第三方插件
 * 解析不到 `@deepseek-ai/*`（pnpm `link:` 不建那份依赖树），所以自己实现。
 * 官方的实现就是深冻结，没有额外 brand，行为一致。
 *
 * @template T
 * @param {T} value - 待冻结的值。
 * @returns {T} 同一个（已冻结的）值。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(/** @type {any} */ (value)[key]);
  return value;
}

/**
 * 统计一组内容块里的文本字符数（与官方 pruner 的 `measureContent` 同口径：只数 text 块）。
 *
 * @param {any[]} blocks - 内容块。
 * @returns {number} 字符数。
 */
function textChars(blocks) {
  let chars = 0;
  if (!Array.isArray(blocks)) return 0;
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      chars += block.text.length;
    }
  }
  return chars;
}

/**
 * 按需修剪：**从新到旧**替换超预算工具结果，省够 `neededTokens` 就停。
 *
 * 为什么不用官方 `pruneSession`：它一趟扫描会把**所有**超预算工具结果一起换掉，
 * 包括很靠前的节点。表层替换会让「从第一个被替换 token 起」的前缀缓存全部失效，
 * 所以一次性全剪等于把缓存断点推到最前面——省 token 的反面。从新到旧剪，断点留在
 * 尾部附近，缓存保留得更多；省够就停，不可逆损失也更小。
 *
 * 替换协议与官方 pruner 完全一致（否则会话会拒绝写入）：
 * 先追加 `compaction/prune`（影子价格：`shadowedRange` / `shadowedSeqs` /
 * `shadowedTokenCount`），再追加 `tool/result`（`surfaceOp: replace` + `sourceEventSeqs`）。
 *
 * 任何前提缺失都返回 `null`，由调用方回退到官方 `pruneSession`。
 *
 * @param {{
 *   pruner: any,
 *   meter: any,
 *   session: any,
 *   neededTokens: number,
 *   log?: (level: string, message: string) => void,
 * }} input - 依赖。
 * @returns {{ pruned: number, charsRemoved: number, selective: boolean } | null} 结果；不可用时 null。
 */
function pruneSelective({ pruner, meter, session, neededTokens, log }) {
  if (typeof session?.append !== 'function') return null;
  if (typeof session?.eventAt !== 'function') return null;
  if (typeof session?.deriveEventMessage !== 'function') return null;
  if (!Array.isArray(session?.surface?.nodes)) return null;
  if (typeof pruner?.pruneContent !== 'function') return null;
  if (typeof meter?.estimateMessage !== 'function') return null;
  let candidates;
  try {
    candidates = [...session.surface.nodes];
  } catch {
    return null;
  }
  const target = Math.max(1, Math.floor(neededTokens));
  let pruned = 0;
  let charsRemoved = 0;
  let tokensSaved = 0;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    if (tokensSaved >= target) break;
    const seq = candidates[index];
    let event;
    try {
      event = session.eventAt(seq);
    } catch {
      continue;
    }
    if (event?.type !== 'tool/result') continue;
    let original;
    try {
      original = session.deriveEventMessage(event);
    } catch {
      continue;
    }
    if (original === null || original === undefined) continue;
    let content;
    try {
      content = pruner.pruneContent(original.content);
    } catch {
      continue;
    }
    if (content === null) continue;
    const charsBefore = textChars(original.content);
    const charsAfter = textChars(content);
    const message = deepFreeze(structuredClone({ ...original, content }));
    try {
      const shadowedTokenCount = meter.estimateMessage(original);
      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount,
      });
      session.append(
        'tool/result',
        { ...event.data, message },
        {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        },
      );
      tokensSaved += Math.max(0, shadowedTokenCount - meter.estimateMessage(message));
    } catch (error) {
      // 已经落地的替换不会回滚（与官方 pruner 一致）；停在这里，别把异常抛给宿主。
      log?.('warn', `[dsh-session-enhance/compact] selective prune stopped at seq ${seq}: ${messageOf(error)}`);
      break;
    }
    pruned += 1;
    charsRemoved += charsBefore - charsAfter;
  }
  return { pruned, charsRemoved, selective: true };
}

/**
 * 创建分级压缩驱动器（与 Cordis 解耦，可离线单测）。
 *
 * @param {{
 *   ctx: any,
 *   readAutoCompact: () => boolean,
 *   logger?: any,
 * }} options - 依赖。
 * @returns {{
 *   attach: () => Array<() => void>,
 *   onPreStep: (payload: any, next: () => Promise<any>) => Promise<any>,
 *   onRequestError: (payload: any, next: () => Promise<any>) => Promise<any>,
 *   onStatus: (payload: any) => void,
 *   runAutoTier: (agent: any, signal?: AbortSignal) => Promise<object>,
 *   pruneAll: (agent: any) => { available: boolean, pruned: number, charsRemoved: number, error?: string },
 *   describe: () => object,
 *   diag: () => object,
 * }} 驱动器。
 */
export function createCompactionDriver({
  ctx,
  readAutoCompact,
  readTierRatios,
  readSummaryEffort,
  readShape,
  logger,
  journalPath,
}) {
  /** 压缩诊断日志（1.41.4；写盘失败不影响主流程）。 */
  const journal = createJournal(journalPath);

  /**
   * 读摘要输入瘦身的某个阈值（1.45.0）。
   *
   * 缺失 / 非法一律返回 `undefined`，由 `shapeSummaryInput` 用它自己的默认值——
   * 这样「没配」与「配了默认值」行为完全一致，不会因为配置读取失败而改变压缩语义。
   *
   * `allowZero` 用于 `keepRecentMessages`：0 是合法值（「不保护任何消息」），
   * 而字符阈值里的 0 由调用方在 `index.js` 里映射成「不截断」。
   *
   * @param {string} key - 阈值名。
   * @param {{ allowZero?: boolean }} [options] - 取值约束。
   * @returns {number | undefined} 阈值。
   */
  function readShapeOption(key, { allowZero = false } = {}) {
    try {
      const options = typeof readShape === 'function' ? readShape() : undefined;
      if (options === null || typeof options !== 'object') return undefined;
      const value = /** @type {Record<string, unknown>} */ (options)[key];
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
      if (value > 0) return value;
      return allowZero && value === 0 ? 0 : undefined;
    } catch {
      return undefined;
    }
  }

  /** 瘦身的累计效果（diag 用：回答「压缩前到底砍掉了多少低密度内容」）。 */
  const shapeTotals = { runs: 0, charsRemoved: 0, tokensRemoved: 0, toolResults: 0, toolCalls: 0 };

  /**
   * 读当前的摘要 reasoning effort（1.42.0）。
   *
   * 配置缺失时用 `low`：摘要不需要深度推理，继承会话的 `max` 会把输出预算烧在 reasoning 上
   * （现场：session-9c876ab3 每次分段摘要 2–6 分钟且正文为空 → 压缩全部失败）。
   *
   * @returns {string} 合法 effort（可能是 `inherit`）。
   */
  function summaryEffortSetting() {
    try {
      const value = typeof readSummaryEffort === 'function' ? readSummaryEffort() : undefined;
      // 1.42.0：归一化后再暴露——`minimal`/`off` 实际按 `low` 执行，
      // diag/journal 里也必须显示真实生效值，否则排障会误读。
      return normalizeSummaryEffort(value === undefined || value === null || value === '' ? DEFAULT_SUMMARY_EFFORT : value);
    } catch {
      return DEFAULT_SUMMARY_EFFORT;
    }
  }

  /**
   * 全进程压缩统计（diag 用；per-agent 的熔断状态另见 `autoStates`）。
   *
   * 1.42.0：这些数字回答「压缩到底跑了几次、失败几次、卡在分块的哪一步」——
   * 以前只有宿主日志（不落盘）与一句泛化的失败文案。
   */
  const compactStats = {
    l2Attempts: 0,
    l2Successes: 0,
    l2Failures: 0,
    chunkedRuns: 0,
    chunkedSegmentCalls: 0,
    chunkedFailures: 0,
    singleShotRecoveries: 0,
    /** 1.45.7：单次摘要不可恢复失败的次数（以前无任何痕迹）。 */
    singleShotFailures: 0,
    /** 1.45.7：最近一次单次摘要失败的结构化现场（会话/错误码/估算与上限）。 */
    lastSingleShotFailure: null,
    lastFailure: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastChunkedAt: null,
  };

  /**
   * 记录一次压缩尝试的失败（diag + journal 共用）。
   *
   * @param {any} error - 抛出的错误。
   * @param {{ phase?: string, sessionId?: string | null, scope?: string }} [meta] - 现场信息。
   * @returns {void}
   */
  function noteFailure(error, meta = {}) {
    const facts = describeFailure(error);
    const at = Date.now();
    compactStats.l2Failures += 1;
    compactStats.lastFailureAt = at;
    compactStats.lastFailure = {
      at,
      phase: meta.phase ?? null,
      scope: meta.scope ?? 'l2',
      sessionId: meta.sessionId ?? null,
      code: facts.code,
      message: facts.message,
      overflow: facts.overflow,
      maxTokens: isMaxTokensFailure(error),
      stackOverflow: isStackOverflowError(error),
    };
  }

  /** 每个 agent 的溢出恢复次数（WeakMap：agent 释放即回收）。 */
  const overflowRetries = new WeakMap();

  /**
   * 当前是否有「本插件自己」正在调用 compaction 引擎。
   *
   * 守卫用它区分两种 `compactIfNeeded('pressure')`：
   * - 插件 L2 主动调用 → 必须放行（否则自己把自己拦住）；
   * - 官方 `agent/pre-step` 监听调用 → 开关打开时要让路（避免同一请求窗口压两次）。
   *
   * @type {number}
   */
  let pluginCallDepth = 0;

  /**
   * 读当前阈值配置（volatile：设置页保存后下一次 pre-step 立即生效）。
   *
   * 1.32.0：**指挥链分层联动**。若该 agent 所在的 preset 提供了 `commanderCompaction`
   * 服务（由 `dsh-commander-mode` 注册），就用它按层给出的比例覆盖全局默认：
   * 指挥官更早压（0.62）、小组长居中（0.68）、子智能体更晚压（0.72）并保留最近工作现场。
   * 拿不到服务时完全保持原有行为——两个插件互不依赖也能工作。
   *
   * @param {any} [agent] - 当前 Agent（省略时只用全局配置）。
   * @returns {{ pruneRatio: unknown, compactRatio: unknown, headroomTokens: number, level?: string, summaryFocus?: string, keepNotes?: string }} 阈值。
   */
  function tierOptions(agent) {
    let ratios = {};
    try {
      const read = typeof readTierRatios === 'function' ? readTierRatios() : undefined;
      if (read !== null && typeof read === 'object') ratios = read;
    } catch {
      ratios = {};
    }
    let layer = undefined;
    try {
      const policy = commanderPolicyFor(ctx, agent);
      if (policy !== undefined && policy !== null) layer = policy;
    } catch {
      layer = undefined;
    }
    return {
      pruneRatio: layer?.pruneRatio ?? /** @type {any} */ (ratios)?.pruneRatio,
      compactRatio: layer?.compactRatio ?? /** @type {any} */ (ratios)?.compactRatio,
      headroomTokens: DEFAULT_HEADROOM_TOKENS,
      // 1.43.0：摘要输出预留（对齐 Claude Code 的 reservedTokensForSummary）。
      // 由 resolveTier 按窗口比例收敛，保证「摘要请求自身也装得下」。
      summaryReserveTokens: DEFAULT_SUMMARY_RESERVE_TOKENS,
      ...(layer === undefined ? {} : {
        level: layer.level,
        label: layer.label,
        summaryFocus: layer.summaryFocus,
        keepNotes: layer.keepNotes,
      }),
    };
  }

  /**
   * 每个 agent 的自动压缩熔断状态。
   *
   * 对齐 Claude Code 的「连续失败 3 次熔断」：摘要连续失败（例如提供方按自己的枚举
   * 拒绝摘要请求）时不能每步重试——真实事故里一个会话因此打了 160 次失败的摘要调用。
   *
   * @type {WeakMap<object, { failures: number, breakerOpen: boolean, warned: boolean }>}
   */
  const autoStates = new WeakMap();

  /** 已就「估算低于提供方实测」告警过的 agent（每 agent 一次，避免每步刷屏）。 */
  const pressureWarned = new WeakSet();

  /** 卸载时恢复原方法的清理函数。 */
  const guardRestorers = [];

  /** 诊断计数：分块兜底触发次数。 */
  let chunkedFallbacks = 0;

  /** 诊断计数：装上分块摘要兜底的引擎实例数。 */
  let summarizerPatches = 0;

  /**
   * 1.41.0：溢出恢复诊断计数。
   *
   * 之前这一段**完全静默**：看到 `llm/retry` 超限但拿不到 compaction 引擎时直接
   * `return`，既不告警也不计数。真实事故（session-3ddd97d9）里 51 次超限重试
   * 没有产生任何 compaction/start，事后无从判断「监听没收到 / 引擎没解析到 / 范围为空」。
   *
   * @type {{ seen: number, attempted: number, failed: number, reentry: number, empty: number, lastError: string }}
   */
  const overflowStats = { seen: 0, attempted: 0, failed: 0, reentry: 0, empty: 0, lastError: '' };

  /**
   * 1.41.1：尚未执行的「溢出压缩」宏任务定时器。
   *
   * 卸载/热载时要取消它们：否则插件已 dispose、定时器仍会去调已释放的服务。
   *
   * @type {Set<any>}
   */
  const pendingOverflowTimers = new Set();

  /**
   * 已经证明「官方单次摘要在本会话上会失败」的会话。
   *
   * 记在 session 上而不是 agent 上：同一会话可能换 agent（重开、子代理）。
   * 命中后该会话的后续压缩直接分块，不再每次先花几秒撞一次单次路径。
   */
  const chunkedRequired = new WeakMap();

  /**
   * 1.45.4：**跨 wrapper 共享**的分块深度（按会话 id）。
   *
   * 必须放在 driver 作用域（而不是 `installChunkedSummarizer` 的闭包里）：闭包变量是
   * 「每层 wrapper 各一份」，一旦出现多层 wrapper 就护不住（这正是 1.45.0 护栏失效的原因）。
   * 正常只有一个 driver、一层 wrapper，这里是防御性兜底：绝不在「摘要的摘要」上再分块。
   *
   * @type {Map<string, number>}
   */
  const chunkedDepthBySession = new Map();

  /** 诊断计数：因「本会话已有分块在跑」而被拒绝的嵌套分块次数。 */
  let chunkedNestedRefused = 0;

  /**
   * 给一个 compaction 引擎装上「主动压缩仲裁器」。
   *
   * 官方 compaction-basic 的自动压缩（`agent/pre-step` 压力路径）会调用
   * `this.compactIfNeeded(agent, 'pressure', signal)`。我们在运行期把该方法包一层，
   * 按三态决定是否放行：
   *
   * | 情形 | 行为 | 为什么 |
   * |---|---|---|
   * | 非 `pressure`（溢出恢复 / 手动 / 切模型） | 原样转发 | 这些是安全网，任何开关都不该拦 |
   * | `pressure` 且是本插件在调（`pluginCallDepth > 0`） | 原样转发 | 否则插件 L2 会把自己拦住 |
   * | `pressure` 且 `autoCompact` **关闭** | **原样转发** | 「关」= 交还官方。5.3.0 之前这里返回 `null`，等于把官方的 80% 兜底也悄悄关掉了 |
   * | `pressure` 且 `autoCompact` **打开** | 返回 `null` | 插件独占主动压缩，官方 pre-step 监听让路，避免同一请求窗口压两次 |
   *
   * 只拦 `trigger === 'pressure'` —— 也就是**主动的**自动压缩；手动 `/compact`
   * （`compactNow`）、切模型检查（`compactPressure`，它不经过本方法）与
   * `context-overflow` 溢出恢复都不受影响。
   *
   * 为什么需要这一层：web 形态的 compaction 实例挂在 preset 的隔离组里
   * （`isolate: { compaction, toolResultPruner }`），profile patch 的 id 定向覆盖
   * 打不到它（Loader 的 id 表只递归 `group: true` 行）。运行期仲裁是唯一能让
   * `autoCompact` 成为「主动自动压缩唯一来源」的可靠手段。
   *
   * @param {any} engine - compaction 服务实例。
   * @returns {void}
   */
  function installAutoGuard(engine) {
    if (engine === null || typeof engine !== 'object') return;
    let original = engine.compactIfNeeded;
    if (typeof original !== 'function') return;

    // 1.45.11：热载自愈（同 installChunkedSummarizer 的 1.45.4/1.45.6 修法）。
    // 若 own property 是本插件上一个模块实例留下的仲裁器，整条链都在闭包里；
    // 删掉 own property 让它回落到官方原型方法，再从干净状态装一层。
    const isOurPatch = typeof original?.name === 'string' && original.name === 'guardedCompactIfNeeded';
    if (isOurPatch && original[AUTO_GUARD_INSTANCE_MARK] !== MODULE_INSTANCE) {
      try {
        if (Reflect.deleteProperty(engine, 'compactIfNeeded')) {
          const restored = engine.compactIfNeeded;
          if (typeof restored === 'function' && restored !== original) {
            log(
              'warn',
              '[dsh-session-enhance/compact] discarded an auto-compaction guard from a previous '
                + 'module instance (hot reload); reinstalling on the official compactIfNeeded',
            );
            installAutoGuard(engine);
            return;
          }
        }
      } catch (error) {
        log('debug', `[dsh-session-enhance/compact] auto guard rebase skipped: ${messageOf(error)}`);
      }
    }

    // 1.45.11：**去重按函数标记，不按对象身份**（同 1.45.4 的摘要 wrapper 修复）。
    // Cordis 的 service 代理每次访问都是新 Proxy，WeakSet 永远不命中；旧实现在每个
    // pre-step 都再包一层，攒到几千层后一调用就栈溢出。标记跨代理、跨访问可读。
    if (original[AUTO_GUARD_MARK] === true) return;

    /** 仲裁版：三态放行/让路，见上面的表。 */
    function guardedCompactIfNeeded(agent, trigger, signal) {
      // 非主动压力路径：安全网，永不拦截。
      if (trigger !== 'pressure') return original.call(this, agent, trigger, signal);
      // 插件自己的调用：放行。
      if (pluginCallDepth > 0) return original.call(this, agent, trigger, signal);
      // 开关关闭：交还官方（「关」必须等于「没装插件」）。
      if (readAutoCompact() !== true) return original.call(this, agent, trigger, signal);
      // 开关打开：官方让路，由插件独占。
      return Promise.resolve(null);
    }
    guardedCompactIfNeeded[AUTO_GUARD_MARK] = true;
    guardedCompactIfNeeded[AUTO_GUARD_INSTANCE_MARK] = MODULE_INSTANCE;
    try {
      engine.compactIfNeeded = guardedCompactIfNeeded;
      guardRestorers.push(() => {
        try {
          const current = engine.compactIfNeeded;
          if (
            current?.[AUTO_GUARD_MARK] === true
            && current?.[AUTO_GUARD_INSTANCE_MARK] === MODULE_INSTANCE
          ) {
            engine.compactIfNeeded = original;
          }
        } catch {
          // 实例已释放/冻结：无需恢复。
        }
      });
    } catch (error) {
      log('warn', `[dsh-session-enhance/compact] could not install auto-compaction guard: ${messageOf(error)}`);
    }
  }

  /**
   * 给某个 agent 可见的所有 compaction 实例装上守卫（preset 隔离组 + Host 平面）。
   *
   * @param {any} agent - Agent。
   * @returns {void}
   */
  function guardForAgent(agent) {
    try {
      const presets = serviceOf(ctx, 'agentPresets');
      if (typeof presets?.serviceFor === 'function') installAutoGuard(presets.serviceFor(agent, 'compaction'));
    } catch {
      // 取不到 preset 实例时继续尝试 Host 平面。
    }
    installAutoGuard(serviceOf(ctx, 'compaction'));
    // 分块摘要兜底：与自动压缩无关，溢出恢复/手动压缩都要用到，所以总是尽力装上。
    ensureSummarizer(agent);
  }

  /**
   * 写一条日志（日志服务缺失/异常都不影响压缩流程）。
   *
   * @param {'info'|'warn'|'debug'} level - 级别。
   * @param {string} message - 文本。
   * @returns {void}
   */
  const log = (level, message) => {
    try {
      logger?.[level]?.(message);
    } catch {
      // 日志失败不能影响主流程。
    }
  };

  /**
   * 解析摘要请求要用的 provider/model（与官方 `summarizeWithLlm` 的优先级一致）。
   *
   * 顺序：引擎配置的 `summarizationProvider/Model` → 最近一次已路由请求 →
   * Agent 自身的 `options`。三者都缺就返回 undefined（分块兜底会因此跳过）。
   *
   * @param {any} agent - Agent。
   * @param {any} engine - compaction 服务实例（其 `config` 是公开契约）。
   * @returns {{ provider: string, model: string } | undefined} 路由。
   */
  function summaryTarget(agent, engine) {
    let configured;
    try {
      configured = engine?.config;
    } catch {
      configured = undefined;
    }
    if (
      typeof configured?.summarizationProvider === 'string'
      && configured.summarizationProvider !== ''
      && typeof configured?.summarizationModel === 'string'
      && configured.summarizationModel !== ''
    ) {
      return { provider: configured.summarizationProvider, model: configured.summarizationModel };
    }
    let header;
    try {
      header = agent?.session?.requestHeader?.()?.config;
    } catch {
      header = undefined;
    }
    if (
      typeof header?.provider === 'string' && header.provider !== ''
      && typeof header?.model === 'string' && header.model !== ''
    ) {
      return { provider: header.provider, model: header.model };
    }
    const options = agent?.options;
    if (
      typeof options?.provider === 'string' && options.provider !== ''
      && typeof options?.model === 'string' && options.model !== ''
    ) {
      return { provider: options.provider, model: options.model };
    }
    return undefined;
  }

  /**
   * 计算分块预算：窗口 − 摘要输出预留 − 工具 schema − 指令余量。
   *
   * 缺窗口/缺服务时返回 undefined，调用方保持官方单次摘要的原有行为。
   *
   * @param {any} agent - Agent。
   * @param {any} engine - compaction 服务实例。
   * @returns {{ available: number, segmentTokens: number, mapMaxTokens: number, mapMaxTokensCap: number, maxSegments: number, maxMapCalls: number, maxSplitDepth: number, singleShotMaxTokens: number } | undefined} 预算。
   */
  function compactionBudget(agent, engine) {
    const session = agent?.session;
    if (session === undefined || session === null) return undefined;
    let contextWindow;
    try {
      const context = typeof session.requestContext === 'function' ? session.requestContext() : undefined;
      if (typeof context?.contextWindow === 'number') contextWindow = context.contextWindow;
    } catch {
      return undefined;
    }
    if (contextWindow === undefined) return undefined;
    let header;
    try {
      header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
    } catch {
      header = undefined;
    }
    const headerMaxTokens = typeof header?.config?.maxTokens === 'number' ? header.config.maxTokens : undefined;
    let engineMaxTokens;
    try {
      if (typeof engine?.config?.maxTokens === 'number') engineMaxTokens = engine.config.maxTokens;
    } catch {
      engineMaxTokens = undefined;
    }
    // 1.43.0：摘要输出预留设**下限**（对齐 Claude Code 的 reservedTokensForSummary）。
    // 官方 `compaction-basic` 默认 maxTokens=65,536 已够大；但部署可能把它配成 0/很小、
    // 或 header 缺 maxTokens——此时若按 0 预留，就会「以为摘要请求装得下、实际自己超窗」。
    const summaryMaxTokens = Math.max(
      engineMaxTokens ?? 0,
      headerMaxTokens ?? 0,
      summaryReserveFor({ contextWindow, summaryReserveTokens: DEFAULT_SUMMARY_RESERVE_TOKENS }),
    );
    return resolveChunkBudget({
      contextWindow,
      summaryMaxTokens,
      toolsTokens: estimateToolsTokens(header?.tools),
    });
  }

  /**
   * 估算一次摘要输入的 token（消息 + 工具 + 指令）。
   *
   * @param {{ messages: readonly any[], tools?: readonly any[] }} input - 摘要输入。
   * @returns {number} token 估算。
   */
  function estimateInputTokens(input) {
    const meter = serviceOf(ctx, 'tokenMeter');
    const estimateMessage =
      typeof meter?.estimateMessage === 'function'
        ? (message) => meter.estimateMessage(message)
        : undefined;
    return estimateSummaryInputTokens(input, estimateMessage);
  }

  /**
   * 把一次 `llm.stream()` 的 finish failure 变成可抛出的错误（保留 code/status/failure）。
   *
   * @param {any} failure - `finish.failure`。
   * @returns {Error} 错误。
   */
  function llmFailureError(failure) {
    const message =
      typeof failure?.message === 'string' && failure.message !== ''
        ? failure.message
        : 'summarization request failed';
    const error = /** @type {Error & { code?: string, status?: number, failure?: unknown }} */ (new Error(message));
    error.name = 'LlmError';
    if (typeof failure?.code === 'string') error.code = failure.code;
    if (typeof failure?.status === 'number') error.status = failure.status;
    error.failure = failure;
    return error;
  }

  /**
   * 为一个分块调用模型：纯文本 user 消息 + 有界输出上限，**不带**工具 schema/toolHistory。
   *
   * 不带工具是有意的：分块请求只做摘要，不需要工具定义；少掉这部分能让段预算
   * 更准确地落在窗口以内（官方单次请求会带完整工具表）。
   *
   * ## 1.42.0：输出上限的自适应重试
   *
   * 现场（session-9c876ab3，2026-12-09）：L2 连续 5 次失败，error 都是
   * `segment summary hit the token cap with no text`；每次 2–6 分钟，手动压缩跑满
   * 1800 秒超时。根因是分段摘要**继承会话的 `reasoningEffort: "max"`**，而输出上限
   * 固定 8192 —— reasoning 先吃光预算，正文为空。
   *
   * 修法（两层）：
   * 1. effort 默认 `low`（配置 `summaryReasoningEffort`，`inherit` 可恢复旧行为）；
   * 2. 万一第一次仍因输出上限无正文，按 {@link planSummaryAttempts} 再试一次：
   *    降 effort 到 `low` 并把输出上限放大到 16384+（最多 32768）。
   *
   * 每次尝试都写一条压缩日志（含 sessionId / 段序号 / 耗时 / effort / maxTokens / 正文长度）：
   * 「卡在哪一段、卡多久」是事后唯一能回答的问题。
   *
   * @param {any} agent - Agent。
   * @param {any} engine - compaction 实例。
   * @param {{ mapMaxTokens?: number, mapMaxTokensCap?: number }} budget - 预算。
   * @param {string} promptText - 段请求文本。
   * @param {{ index?: number, total?: number }} meta - 段元信息（日志用）。
   * @param {AbortSignal | undefined} signal - 取消信号。
   * @returns {Promise<{ text: string }>} 段摘要。
   */
  async function mapSummarySegment(agent, engine, budget, promptText, meta, signal) {
    const llm = agentService(ctx, agent, 'llm') ?? serviceOf(ctx, 'llm');
    if (typeof llm?.stream !== 'function') {
      throw new Error('chunked compaction: the llm service is unavailable');
    }
    const target = summaryTarget(agent, engine);
    if (target === undefined) {
      throw new Error('chunked compaction: no provider/model is available for summarization');
    }
    const session = agent?.session;
    const sessionId = typeof session?.id === 'string' && session.id !== '' ? session.id : null;
    const index = meta?.index ?? '?';
    const total = meta?.total ?? '?';
    const effort = resolveSummaryEffort(agent, summaryEffortSetting());
    const attempts = planSummaryAttempts({
      effort,
      maxTokens: budget?.mapMaxTokens,
      capMaxTokens: budget?.mapMaxTokensCap,
    });
    let lastEmptyCapError;
    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
      const attempt = attempts[attemptIndex];
      compactStats.chunkedSegmentCalls += 1;
      const startedAt = Date.now();
      journal.write('segment-start', {
        sessionId,
        segment: index,
        total,
        attempt: attemptIndex + 1,
        effort: attempt.effort,
        maxTokens: attempt.maxTokens,
        promptChars: typeof promptText === 'string' ? promptText.length : null,
        reason: attempt.reason,
      });
      const options = {
        provider: target.provider,
        model: target.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }],
        maxTokens: attempt.maxTokens,
        // 1.41.7：压缩摘要必须显式带 effort（见 lib/compact/summary-effort.mjs 的现象与根因）。
        // 1.42.0：默认不再继承会话的高 effort（那是 `max-tokens + 空正文` 的根因）。
        reasoningEffort: attempt.effort,
        ...(sessionId === null ? {} : { sessionId }),
        purpose: 'compaction',
        ...(signal === undefined || signal === null ? {} : { signal }),
      };
      let text = '';
      let finish;
      try {
        for await (const chunk of llm.stream(options)) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
          else if (chunk?.type === 'finish') finish = chunk.reason;
        }
      } catch (error) {
        journal.write('segment-failed', {
          sessionId,
          segment: index,
          total,
          attempt: attemptIndex + 1,
          effort: attempt.effort,
          maxTokens: attempt.maxTokens,
          elapsedMs: Date.now() - startedAt,
          message: messageOf(error).slice(0, 300),
        });
        throw error;
      }
      const elapsedMs = Date.now() - startedAt;
      if (finish?.kind === 'error' || finish?.kind === 'aborted') {
        const error = llmFailureError(finish.failure);
        journal.write('segment-failed', {
          sessionId,
          segment: index,
          total,
          attempt: attemptIndex + 1,
          effort: attempt.effort,
          maxTokens: attempt.maxTokens,
          elapsedMs,
          message: messageOf(error).slice(0, 300),
        });
        throw error;
      }
      if (finish?.kind === 'max-tokens') {
        // 推理模型的 reasoning 可能吃掉输出上限：有正文就接受并标注，没有才算失败。
        if (text.trim() === '') {
          const error = /** @type {Error & { code?: string }} */ (new Error('segment summary hit the token cap with no text'));
          error.code = 'MAX_TOKENS';
          lastEmptyCapError = error;
          journal.write('segment-failed', {
            sessionId,
            segment: index,
            total,
            attempt: attemptIndex + 1,
            effort: attempt.effort,
            maxTokens: attempt.maxTokens,
            elapsedMs,
            message: error.message,
          });
          if (attemptIndex + 1 < attempts.length) {
            log(
              'warn',
              `[dsh-session-enhance/compact] segment ${index}/${total} produced no text at the output cap `
                + `(effort=${attempt.effort}, maxTokens=${attempt.maxTokens}, ${Math.round(elapsedMs / 1000)}s); `
                + `retrying with effort=${attempts[attemptIndex + 1].effort} and maxTokens=${attempts[attemptIndex + 1].maxTokens}`,
            );
            continue;
          }
          throw error;
        }
        journal.write('segment-done', {
          sessionId,
          segment: index,
          total,
          attempt: attemptIndex + 1,
          effort: attempt.effort,
          maxTokens: attempt.maxTokens,
          elapsedMs,
          textChars: text.trim().length,
          truncated: true,
        });
        log(
          'warn',
          `[dsh-session-enhance/compact] segment ${index}/${total} summary hit the output cap; keeping partial text `
            + `(effort=${attempt.effort}, maxTokens=${attempt.maxTokens}, ${Math.round(elapsedMs / 1000)}s)`,
        );
        return { text: `${text}\n[segment summary truncated at the output cap]` };
      }
      if (text.trim() === '') {
        const error = new Error('chunked compaction: a segment summary produced no text');
        journal.write('segment-failed', {
          sessionId,
          segment: index,
          total,
          attempt: attemptIndex + 1,
          effort: attempt.effort,
          maxTokens: attempt.maxTokens,
          elapsedMs,
          message: error.message,
        });
        throw error;
      }
      journal.write('segment-done', {
        sessionId,
        segment: index,
        total,
        attempt: attemptIndex + 1,
        effort: attempt.effort,
        maxTokens: attempt.maxTokens,
        elapsedMs,
        textChars: text.trim().length,
        truncated: false,
      });
      return { text };
    }
    // 理论不可达（循环内要么 return 要么 throw），保留兜底以保持类型/语义完整。
    throw lastEmptyCapError instanceof Error
      ? lastEmptyCapError
      : new Error('segment summary produced no text');
  }

  /**
   * 给一个 compaction 引擎实例装上「分块摘要兜底」。
   *
   * 官方把 `summarize()` 描述为「唯一的 subclass customization hook」；第三方插件
   * 无法 import 官方类，所以在运行期包一层实例方法（与 `installAutoGuard` 同一手法）。
   * 行为：
   *
   * | 情形 | 动作 |
   * |---|---|
   * | 预算算不出来（缺窗口/缺 meter） | 原样转发（保持旧行为） |
   * | 估算在预算内 | 先走官方单次；只有它抛**可回退**失败才转分块 |
   * | 估算超预算 | 直接分块（省掉一次注定失败的巨大请求） |
   *
   * 可回退失败见 `isRecoverableSummaryFailure`：上下文超限、JS 栈溢出、输出上限截断。
   * 其它错误（认证、配额、工具协议）一律原样抛出，不该被「分块」掩盖。
   *
   * @param {any} engine - compaction 服务实例。
   * @returns {void}
   */
  function installChunkedSummarizer(engine) {
    if (engine === null || typeof engine !== 'object') return;
    const original = engine.summarize;
    if (typeof original !== 'function') return;

    // 1.45.5/1.45.6：**热载自愈**。
    //
    // 旧版本（≤1.45.3）装上去的 wrapper 没有 Symbol 标记，而且是以 own property 覆盖在
    // 服务实例上（官方实现是原型方法）。HMR 热载只换模块、不重建引擎实例，于是新代码
    // 可能装在一整条旧链之上——**旧链的闭包不受新代码的护栏约束**，递归照旧。
    //
    // 1.45.4 的标记只能挡住「同一模块实例」的重复安装；跨模块实例（HMR）需要另一层区分：
    // 若当前 own property 是本插件补丁（名字 `patchedSummarize`）但**不是本模块实例装的**，
    // 说明它（以及它下面埋着的更旧链）来自上一个模块实例。整条链只存在于闭包里，删掉这个
    // own property 就能一次性全部丢弃，让 `summarize` 回落到原型上的官方实现，再从干净状态
    // 装一层。只认 `patchedSummarize` 这个名字，不会误删别的插件补丁。
    const isOurPatch = typeof original?.name === 'string' && original.name === 'patchedSummarize';
    if (isOurPatch && original[SUMMARIZER_INSTANCE_MARK] !== MODULE_INSTANCE) {
      try {
        if (Reflect.deleteProperty(engine, 'summarize')) {
          const restored = engine.summarize;
          if (typeof restored === 'function' && restored !== original) {
            log(
              'warn',
              '[dsh-session-enhance/compact] discarded a chunked-summarizer wrapper from a previous '
                + 'module instance (hot reload); reinstalling on the official summarizer',
            );
            journal.write('summarizer-legacy-wrapper-removed', {
              hadMarker: original[CHUNKED_SUMMARIZER_MARK] === true,
            });
            installChunkedSummarizer(engine);
            return;
          }
        }
      } catch (error) {
        log('debug', `[dsh-session-enhance/compact] wrapper rebase skipped: ${messageOf(error)}`);
      }
    }

    // 1.45.4：**根因修复**——去重必须按「函数标记」而不是「对象身份」。
    //
    // Cordis 的 service 每次属性访问都会返回**新的 Proxy**（`createTraceable` /
    // `createShadowMethod`，见 `@deepseek-ai/cordis/lib/index.js`）：`ctx.compaction`、
    // `agentPresets.serviceFor(agent,'compaction')` 每次拿到的都是新对象，`WeakSet` 因此
    // **永远认不出「这条真实服务已经补过」**。于是每次 `ensureSummarizer` 都再包一层：
    // `original` 变成上一次的 `patchedSummarize`，形成
    //   official ← patched_1 ← patched_2 ← … ← patched_N
    // 的链。每个 wrapper 的 `synthesizing` 是**自己的闭包变量**，只护得住自己那层；而
    // `deps.synthesize()` 调到的 `original` 恰好是下一层 wrapper → 继续分块。
    //
    // 真实事故（session-a08fa16a，2026-12-10）：`agent/pre-step` 每步都 `guardForAgent`
    // → `ensureSummarizer`；19 回合 / 304 步的会话在真机上攒出 **125 层 wrapper**。
    // 自动压缩因此跑了 **63 分钟**（中止时 125 条 `chunked-failed` 同时冒泡，
    // elapsedMs 22s→3762s、segmentCalls 1→132），手动压缩 23.5 分钟后 `SUMMARY_FAILED`。
    // 沙箱复现：同一引擎被装 3 次（`originalName` 依次为 summarize→patchedSummarize→
    // patchedSummarize），总摘要栈显示 `retryTransient → synthesize → original.call`
    // 直接进到 `patchedSummarize`。
    //
    // 用全局 Symbol 挡住重复安装；跨 wrapper 的深度护栏见 `chunkedDepthBySession`。
    if (original[CHUNKED_SUMMARIZER_MARK] === true) {
      return;
    }

    /**
     * 1.45.0：闭包级护栏（保留为最后一道防线）。
     *
     * 总摘要期间（`synthesizing === true`）`patchedSummarize` 只转发 `original`，不再分块。
     * 注意它只能覆盖**本 wrapper**：历史上多层 wrapper 叠加时它护不住（见上面 1.45.4 的根因）。
     */
    let synthesizing = false;

    /** 包装后的摘要入口。 */
    async function patchedSummarize(input, agent, signal) {
      const engineInstance = this === undefined || this === null ? engine : this;
      // 1.45.4：跨 wrapper 的分块深度护栏（防御性；根因见 installChunkedSummarizer）。
      // 正常情况下只有一层 wrapper；这里保证即使将来又出现多层（热载残留、别的 driver），
      // 也绝不在「摘要的摘要」上再起一次分块——直接退回单次摘要。
      const depthKey = typeof agent?.session?.id === 'string' ? agent.session.id : null;
      const activeDepth = depthKey === null ? 0 : (chunkedDepthBySession.get(depthKey) ?? 0);
      if (activeDepth > 0) {
        chunkedNestedRefused += 1;
        log(
          'warn',
          `[dsh-session-enhance/compact] refusing a nested chunked summary (depth=${activeDepth}); `
            + 'forwarding to the single-shot summarizer',
        );
        journal.write('chunked-nested-refused', { sessionId: depthKey, depth: activeDepth });
        return original.call(engineInstance, input, agent, signal);
      }
      // 递归护栏：总摘要期间不再分块（闭包级，只覆盖本 wrapper）。
      if (synthesizing) return original.call(engineInstance, input, agent, signal);
      let budget;
      try {
        budget = compactionBudget(agent, engineInstance);
      } catch {
        budget = undefined;
      }
      if (budget === undefined) return original.call(engineInstance, input, agent, signal);

      // 1.45.0：**摘要输入瘦身**（见 lib/compact/shape.mjs）。
      //
      // 官方单次摘要与本插件的分块摘要都把 `input.messages` 原样交给模型，而这里面
      // 体积最大的两类内容——tool result 正文与 tool-call `arguments`（整份文件内容、
      // 整段脚本、构建日志）——信息密度最低。原样送进去的后果是双重的：无关内容挤占
      // 摘要预算（无关内容保留），真正承载意图的对话文本被挤到预算外、被「丢最旧」
      // 策略整段丢弃（关键上下文丢失）。
      //
      // 瘦身只改写块内文本，**不删消息、不删内容块**，因此 tool-call / tool-result 的
      // 协议配对与官方 `summarize({ messages, tools })` 的输入契约都不变；最近
      // `DEFAULT_KEEP_RECENT_MESSAGES` 条消息原样保留（当前回合的现场）。
      let shapedInput = input;
      let shapeStats;
      try {
        const shaped = shapeSummaryInput(input, {
          toolResultChars: readShapeOption('toolResultChars'),
          toolCallArgChars: readShapeOption('toolCallArgChars'),
          argValueChars: readShapeOption('argValueChars'),
          textChars: readShapeOption('textChars'),
          keepRecentMessages: readShapeOption('keepRecentMessages', { allowZero: true }),
        });
        shapedInput = shaped.input;
        shapeStats = shaped.stats;
      } catch (error) {
        // 瘦身是纯优化：任何异常都必须退回原输入，绝不能让压缩因此失败。
        log('debug', `[dsh-session-enhance/compact] summary input shaping skipped: ${messageOf(error)}`);
        shapedInput = input;
        shapeStats = undefined;
      }
      const shapeSummary = shapeStats === undefined ? null : describeShape(shapeStats);
      if (shapeSummary !== null && shapeSummary.charsRemoved > 0) {
        shapeTotals.runs += 1;
        shapeTotals.charsRemoved += shapeSummary.charsRemoved;
        shapeTotals.tokensRemoved += shapeSummary.tokensRemoved;
        shapeTotals.toolResults += shapeSummary.toolResults;
        shapeTotals.toolCalls += shapeSummary.toolCalls;
        log(
          'info',
          `[dsh-session-enhance/compact] summary input shaped: ${shapeSummary.charsBefore} → ${shapeSummary.charsAfter} chars `
            + `(~${shapeSummary.tokensRemoved} tokens of low-density tool output/arguments removed; `
            + `${shapeSummary.toolResults} tool result(s), ${shapeSummary.toolCalls} tool call(s))`,
        );
      }

      let estimated;
      try {
        estimated = estimateInputTokens(shapedInput);
      } catch {
        estimated = undefined;
      }
      const session = agent?.session;
      const forcedChunked = session !== undefined && session !== null && chunkedRequired.get(session) === true;
      // 1.43.0：单次摘要上限 = min(可用预算, max(250K, 窗口 × 0.8))，大会话**优先单次**
      //（复用前缀缓存、少一个分块单点失败面）；只有超窗/栈溢出/超时才退到分块。
      // 历史事故里 2.1M 字符的单次请求让官方路径抛 RangeError——现在它按「可回退」处理。
      /**
       * 单次摘要的「可回退」失败：
       * - 上下文超窗 / JS 栈溢出 / 输出上限截断（1.42.0）；
       * - **超时**（1.43.0）：单次请求上限放大到「窗口 × 0.8」后，超大请求更容易慢到超时，
       *   而分块是更小的请求，退到分块比整次判死合理（对齐 Claude Code「一次摘要失败可退回」）。
       *
       * 但**排除同时命中「瞬态」的文案**（504 gateway timeout / ETIMEDOUT / socket hang up）：
       * 那些是上游/网络慢，`retryTransient` 已经退避重试过；再走一整轮分块只会把等待翻倍，
       * 上游恢复后重试单次更划算。（`pi-ai idle timeout`、`Request timed out.` 不命中瞬态，
       * 仍会立刻回退分块。）
       */
      const recoverable = (error) =>
        isRecoverableSummaryFailure(error)
        || (isTimeoutFailure(error) && !isTransientUpstreamFailure(error));
      // 1.33.0：预判用**保守估算**（乘 ESTIMATE_SAFETY_FACTOR）而不是裸估算。
      // 低估会让"以为装得下"的请求真的发出去然后 400；临界案例主动走分块更划算。
      let safeEstimated = estimated;
      try {
        safeEstimated = estimateSummaryInputTokensSafe(shapedInput, undefined);
      } catch {
        safeEstimated = estimated;
      }
      const pathDecision = decideSummaryPath({
        estimated: safeEstimated,
        available: budget.available,
        singleShotMaxTokens: budget.singleShotMaxTokens,
      });
      if (!forcedChunked && pathDecision.singleShot) {
        try {
          // 暂时性上游失败（429/503/连接错误）在这里重试：`llm-retry` 不覆盖摘要调用，
          // 不补这一层的话一次 503 就会让整次压缩判死（现场见 SUMMARY_TRANSIENT_RETRY_ATTEMPTS）。
          return await retryTransient(
            () => original.call(engineInstance, shapedInput, agent, signal),
            {
              signal,
              attempts: SUMMARY_TRANSIENT_RETRY_ATTEMPTS,
              slowAttempts: SUMMARY_SLOW_RETRY_ATTEMPTS,
              log,
              label: 'single-shot summary',
            },
          );
        } catch (error) {
          if (!recoverable(error)) {
            // 1.45.7：单次摘要的**不可恢复失败**以前是静默抛出——排障时只能看到
            // `compaction/end.error = "Connection error."`，分不清是单次还是分块、
            // 是模型调用还是本地逻辑（见 conventions §9 2026-12-10 的沙箱回放）。
            const facts = describeFailure(error);
            compactStats.singleShotFailures += 1;
            compactStats.lastSingleShotFailure = {
              at: Date.now(),
              sessionId: typeof session?.id === 'string' ? session.id : null,
              code: facts.code,
              message: facts.message,
              timeout: isTimeoutFailure(error),
              overflow: facts.overflow,
              estimated: safeEstimated ?? null,
              singleShotMaxTokens: typeof budget.singleShotMaxTokens === 'number' ? budget.singleShotMaxTokens : null,
            };
            journal.write('single-shot-failed', {
              sessionId: typeof session?.id === 'string' ? session.id : null,
              code: facts.code,
              message: facts.message,
              timeout: isTimeoutFailure(error),
              overflow: facts.overflow,
              estimated: safeEstimated ?? null,
              singleShotMaxTokens: typeof budget.singleShotMaxTokens === 'number' ? budget.singleShotMaxTokens : null,
              ...(shapeSummary === null ? {} : { shape: shapeSummary }),
            });
            log(
              'warn',
              '[dsh-session-enhance/compact] single-shot summary failed with a non-recoverable error'
                + ` (${facts.code ?? error?.name ?? 'error'}): ${facts.message}; not falling back to chunked`,
            );
            throw error;
          }
          compactStats.singleShotRecoveries += 1;
          if (session !== undefined && session !== null) chunkedRequired.set(session, true);
          const facts = describeFailure(error);
          journal.write('single-shot-recoverable', {
            sessionId: typeof session?.id === 'string' ? session.id : null,
            code: facts.code,
            message: facts.message,
            maxTokens: isMaxTokensFailure(error),
            stackOverflow: isStackOverflowError(error),
            timeout: isTimeoutFailure(error),
            overflow: facts.overflow,
            ...(shapeSummary === null ? {} : { shape: shapeSummary }),
          });
          log(
            'warn',
            '[dsh-session-enhance/compact] single-shot summary failed'
              + ` (${facts.code ?? error?.name ?? 'error'}): ${facts.message}; `
              + 'falling back to a chunked summary (remembered for this session)',
          );
        }
      } else {
        log(
          'info',
          `[dsh-session-enhance/compact] summary input ~${safeEstimated ?? estimated ?? '?'} tokens (conservative) `
            + `does not fit the single-shot cap (${pathDecision.reason})${forcedChunked ? ' (session remembered)' : ''}; `
            + 'using a chunked summary',
        );
      }

      chunkedFallbacks += 1;
      compactStats.chunkedRuns += 1;
      compactStats.lastChunkedAt = Date.now();
      const chunkedStartedAt = Date.now();
      // 1.42.0：段调用数是**本次运行**的增量（全局累计会让两条并发会话互相干扰）。
      const chunkedSegmentCallsBefore = compactStats.chunkedSegmentCalls;
      const chunkedSegmentsUsed = () => compactStats.chunkedSegmentCalls - chunkedSegmentCallsBefore;
      const chunkedSessionId = typeof session?.id === 'string' ? session.id : null;
      // 1.32.0：把该层的「必须保留」要点交给分块摘要，让每一段都朝同一方向收敛。
      const layerPolicy = commanderPolicyFor(ctx, agent);
      const focus = layerPolicy === undefined
        ? ''
        : [layerPolicy.summaryFocus, layerPolicy.keepNotes].filter((part) => typeof part === 'string' && part !== '').join('；');
      journal.write('chunked-start', {
        sessionId: chunkedSessionId,
        available: budget.available,
        segmentTokens: budget.segmentTokens,
        mapMaxTokens: budget.mapMaxTokens,
        mapMaxTokensCap: budget.mapMaxTokensCap,
        summaryEffort: summaryEffortSetting(),
        singleShotRecovered: !forcedChunked && pathDecision.singleShot,
        ...(shapeSummary === null ? {} : { shape: shapeSummary }),
      });
      try {
        // 1.45.4：标记本会话有一次分块运行在跑（跨 wrapper 共享，见 chunkedDepthBySession）。
        if (depthKey !== null) {
          chunkedDepthBySession.set(depthKey, (chunkedDepthBySession.get(depthKey) ?? 0) + 1);
        }
        const result = await chunkedSummarize({
          input: shapedInput,
          agent,
          signal,
          budget,
          focus,
          deps: {
            // 段摘要与最终汇总各是一次独立的 `llm.stream()`：与单次摘要同病，
            // `llm-retry` 覆盖不到，必须在这里重试暂时性上游失败。
            mapSegment: (promptText, meta, segmentSignal) =>
              retryTransient(
                () => mapSummarySegment(agent, engineInstance, budget, promptText, meta, segmentSignal ?? signal),
                {
                  signal: segmentSignal ?? signal,
                  attempts: SUMMARY_TRANSIENT_RETRY_ATTEMPTS,
                  slowAttempts: SUMMARY_SLOW_RETRY_ATTEMPTS,
                  log,
                  label: `segment summary ${meta?.index ?? '?'}/${meta?.total ?? '?'}`,
                },
              ),
            // 段摘要与最终汇总各是一次独立的 `llm.stream()`：与单次摘要同病，
            // `llm-retry` 覆盖不到，必须在这里重试暂时性上游失败。
            //
            // 1.45.0：`synthesizing` 置位期间，官方 summarizer 内部若再调 `engine.summarize`
            // 会被递归护栏直接转发回 `original`，不会重新进入分块（见 installChunkedSummarizer）。
            synthesize: (reducedInput, reducedSignal) =>
              retryTransient(
                async () => {
                  synthesizing = true;
                  try {
                    return await original.call(engineInstance, reducedInput, agent, reducedSignal ?? signal);
                  } finally {
                    synthesizing = false;
                  }
                },
                {
                  signal: reducedSignal ?? signal,
                  attempts: SUMMARY_TRANSIENT_RETRY_ATTEMPTS,
                  slowAttempts: SUMMARY_SLOW_RETRY_ATTEMPTS,
                  log,
                  label: 'chunked summary synthesis',
                },
              ),
            isOverflow: isOverflowFailure,
            // 1.42.0：栈溢出 / 输出上限截断也按可恢复处理（段内二分、总摘要降级）。
            isRecoverable: isRecoverableSummaryFailure,
            log,
          },
        });
        journal.write('chunked-done', {
          sessionId: chunkedSessionId,
          elapsedMs: Date.now() - chunkedStartedAt,
          segmentCalls: chunkedSegmentsUsed(),
        });
        return result;
      } catch (error) {
        compactStats.chunkedFailures += 1;
        journal.write('chunked-failed', {
          sessionId: chunkedSessionId,
          elapsedMs: Date.now() - chunkedStartedAt,
          segmentCalls: chunkedSegmentsUsed(),
          message: messageOf(error).slice(0, 300),
        });
        throw error;
      } finally {
        // 1.45.4：退出分块运行，归还本会话的深度计数。
        if (depthKey !== null) {
          const left = (chunkedDepthBySession.get(depthKey) ?? 1) - 1;
          if (left <= 0) chunkedDepthBySession.delete(depthKey);
          else chunkedDepthBySession.set(depthKey, left);
        }
      }
    }
    patchedSummarize[CHUNKED_SUMMARIZER_MARK] = true;
    patchedSummarize[SUMMARIZER_INSTANCE_MARK] = MODULE_INSTANCE;

    try {
      engine.summarize = patchedSummarize;
      summarizerPatches += 1;
      guardRestorers.push(() => {
        try {
          const current = engine.summarize;
          if (
            current?.[CHUNKED_SUMMARIZER_MARK] === true
            && current?.[SUMMARIZER_INSTANCE_MARK] === MODULE_INSTANCE
          ) {
            engine.summarize = original;
          }
        } catch {
          // 实例已释放/冻结：无需恢复。
        }
      });
      log('info', '[dsh-session-enhance/compact] chunked summarizer installed on the compaction engine');
      // 1.45.4：记一条安装记录。**同一引擎只会出现一次**；如果同一个会话的日志里重复出现
      // `originalName: "patchedSummarize"`，说明又出现了多层 wrapper（本次事故的指纹）。
      journal.write('summarizer-patched', {
        total: summarizerPatches,
        originalName: typeof original?.name === 'string' ? original.name : typeof original,
        alreadyMarked: original?.[CHUNKED_SUMMARIZER_MARK] === true,
      });
    } catch (error) {
      log(
        'warn',
        `[dsh-session-enhance/compact] could not install the chunked summarizer: ${messageOf(error)}`,
      );
    }
  }

  /**
   * 给某个 agent 可见的所有 compaction 实例装上分块摘要兜底。
   *
   * @param {any} agent - Agent。
   * @returns {void}
   */
  function ensureSummarizer(agent) {
    try {
      const presets = serviceOf(ctx, 'agentPresets');
      if (typeof presets?.serviceFor === 'function') {
        installChunkedSummarizer(presets.serviceFor(agent, 'compaction'));
      }
    } catch {
      // 取不到 preset 实例时继续尝试 Host 平面。
    }
    installChunkedSummarizer(serviceOf(ctx, 'compaction'));
  }

  /**
   * 读当前会话的 token 测量与窗口信息。
   *
   * 除了 `tokenMeter.measure()` 的估算总量，还读 `contextPressure()` 的
   * **提供方实测 prompt 大小**（最近一次成功请求的 provider usage）。两者都要带出去：
   * `measure()` 的 usage 锚点失效时会退回 `chars/4` 启发式（对中文/JSON 明显低估），
   * 只用估算值会让压力判定「虚低」，从而一直不压缩（真实事故：turn 426 起实测已越阈值，
   * 但 18 个回合没有一次压缩尝试）。
   *
   * @param {any} agent - Agent。
   * @returns {{
   *   totalTokens?: number,
   *   contextWindow?: number,
   *   maxTokens?: number,
   *   baselineKind?: string,
   *   providerPressureTokens?: number,
   * } | undefined} 测量。
   */
  function measure(agent) {
    const session = agent?.session;
    if (session === undefined || session === null) return undefined;
    const meter = serviceOf(ctx, 'tokenMeter');
    if (typeof meter?.measure !== 'function') return undefined;
    let totalTokens;
    let baselineKind;
    try {
      const measured = meter.measure(session);
      if (typeof measured?.totalTokens === 'number' && Number.isFinite(measured.totalTokens)) {
        totalTokens = measured.totalTokens;
      }
      if (typeof measured?.baseline?.kind === 'string') baselineKind = measured.baseline.kind;
    } catch (error) {
      log('debug', `[dsh-session-enhance/compact] measure failed: ${messageOf(error)}`);
      return undefined;
    }
    let providerPressureTokens;
    try {
      const pressure = typeof meter.contextPressure === 'function' ? meter.contextPressure(session) : undefined;
      if (typeof pressure?.pressureTokens === 'number' && Number.isFinite(pressure.pressureTokens)) {
        providerPressureTokens = pressure.pressureTokens;
      }
    } catch {
      // 压力投影不可用时只用估算值（与旧行为一致）。
    }
    let contextWindow;
    let maxTokens;
    try {
      const context = typeof session.requestContext === 'function' ? session.requestContext() : undefined;
      if (typeof context?.contextWindow === 'number') contextWindow = context.contextWindow;
    } catch {
      // 窗口缺失时 resolveTier 会返回 none。
    }
    try {
      const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
      if (typeof header?.config?.maxTokens === 'number') maxTokens = header.config.maxTokens;
    } catch {
      // 输出预留缺失按 0 处理。
    }
    return { totalTokens, contextWindow, maxTokens, baselineKind, providerPressureTokens };
  }

  /**
   * 取/建某个 agent 的自动压缩熔断状态。
   *
   * @param {any} agent - Agent。
   * @returns {{ failures: number, breakerOpen: boolean, warned: boolean }} 状态。
   */
  function autoStateOf(agent) {
    let state = autoStates.get(agent);
    if (state === undefined) {
      state = {
        failures: 0,
        breakerOpen: false,
        warned: false,
        forceOverflowNext: false,
        // 1.37.0：超限重试期间的压缩限流（同一轮最多 2 次）。
        lastOverflowTurn: null,
        overflowCompactions: 0,
        // 1.40.0：同一回合最多压 MAX_COMPACT_PER_TURN 次（压过就留给下一回合）。
        compactTurn: null,
        compactCount: 0,
        // 1.40.0：压缩进行中的打点（供 statusFor 暴露「压缩中，已 N 秒」）。
        compactionStartedAt: null,
        compactionPhase: null,
        // 1.41.0：提供方**已经确认过上下文超限**（收到过 CONTEXT_WINDOW_EXCEEDED 的
        // llm/retry / agent/request-error）。一旦为 true，pre-step 不再把压缩推迟到
        // turn-stopping —— 被用户中止的回合永远走不到 turn-stopping，推迟就等于不压
        // （现场：失败后三个回合从头到尾 51 次超限重试，没有一次压缩尝试）。
        providerOverflow: false,
        // 1.41.0：上次决策是「推迟到 turn-stopping」，但那次回合中止/没机会压。
        // 下一次 pre-step 不再推迟，直接压（否则压力永远降不下来）。
        deferredPending: false,
        // 1.42.0：确定性失败后的冷却截止时刻（毫秒时间戳）与失败类别。
        // 冷却期内不再自动重试；空闲重置只对暂时性失败生效（见 onStatus）。
        cooldownUntil: null,
        lastFailureKind: null,
      };
      autoStates.set(agent, state);
    }
    return state;
  }

  /**
   * 清零熔断状态（压缩成功、新一轮开始或手动压缩成功后调用）。
   *
   * @param {any} agent - Agent。
   * @returns {void}
   */
  function resetAutoFailures(agent) {
    if (agent === undefined || agent === null) return;
    const state = autoStates.get(agent);
    if (state === undefined) return;
    state.failures = 0;
    state.breakerOpen = false;
    state.warned = false;
    // 1.42.0：冷却与失败类别一起清（成功 / 手动压缩成功 / 暂时性失败后恢复）。
    state.cooldownUntil = null;
    state.lastFailureKind = null;
  }

  /**
   * 记录一次分级决策（供 `statusFor` / `get` RPC 回答「为什么这一轮没压」）。
   *
   * 1.42.0：闸门（推迟 / 同回合限次 / 冷却 / 熔断）的**早退返回值**必须写回来，
   * 否则面板看到的永远是闸门之前的原始决策（现场审查发现 COOLDOWN 原因被丢弃）。
   *
   * @param {any} agent - Agent（可缺省）。
   * @param {object} decision - 要记录的决策。
   * @returns {object} 原样返回 decision（便于 `return recordDecision(...)`）。
   */
  function recordDecision(agent, decision) {
    if (agent !== undefined && agent !== null) {
      try {
        autoStateOf(agent).lastDecision = decision;
      } catch {
        // 状态不可写（极端情况）不影响压缩主流程。
      }
    }
    return decision;
  }

  /**
   * 计算某个 agent 的有效窗口（模型窗口 − 输出预留）。
   *
   * @param {any} agent - Agent。
   * @returns {number | undefined} 有效窗口。
   */
  function effectiveWindowFor(agent) {
    const session = agent?.session;
    if (session === undefined || session === null) return undefined;
    let contextWindow;
    let maxTokens;
    try {
      const context = typeof session.requestContext === 'function' ? session.requestContext() : undefined;
      if (typeof context?.contextWindow === 'number') contextWindow = context.contextWindow;
    } catch {
      return undefined;
    }
    try {
      const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
      if (typeof header?.config?.maxTokens === 'number') maxTokens = header.config.maxTokens;
    } catch {
      // 输出预留缺失按 0 处理。
    }
    return effectiveWindow({ contextWindow, maxTokens });
  }

  /**
   * 供 RPC 读取的 per-agent 自动压缩状态（熔断、有效窗口、最近一次决策）。
   *
   * `lastDecision` 是「为什么这一轮没压」的唯一可查来源：`get` RPC 会把它带给
   * 浏览器半，动作行的 tooltip 直接展示 tier / reason / 阈值。
   *
   * @param {any} agent - Agent。
   * @returns {{
   *   autoFailures: number,
   *   breakerOpen: boolean,
   *   effectiveWindow: number | null,
   *   lastDecision: object | null,
   *   lastPruned: number,
   * }} 状态。
   */
  function statusFor(agent) {
    const state = agent === undefined || agent === null ? undefined : autoStates.get(agent);
    const window = effectiveWindowFor(agent);
    let lastDecision = state?.lastDecision;
    if (lastDecision === undefined) {
      // 还没走过 pre-step（或本轮还没决策）：自动压缩关闭时答案是 AUTO_OFF；
      // 打开时按需算一次——面板打开时调用，代价是一次 O(surface) 测量。
      if (readAutoCompact() !== true) {
        lastDecision = { tier: TIER.NONE, reason: REASON.AUTO_OFF };
      } else {
        try {
          lastDecision = decide(agent);
        } catch {
          lastDecision = { tier: TIER.NONE, reason: REASON.NO_MEASUREMENT };
        }
      }
    }
    return {
      autoFailures: state?.failures ?? 0,
      breakerOpen: state?.breakerOpen === true,
      effectiveWindow: typeof window === 'number' ? window : null,
      lastDecision: lastDecision === undefined ? null : lastDecision,
      // 1.41.0：暴露「提供方已确认超限」「上次推迟未压」两个门闩，
      // 让面板能回答「为什么这一轮又不压」。
      providerOverflow: state?.providerOverflow === true,
      deferredPending: state?.deferredPending === true,
      lastPruned: state?.lastPruned ?? 0,
      // 1.42.0：确定性失败后的冷却（回答「为什么现在是 COOLDOWN 而不是又压一次」）。
      cooldownUntil: typeof state?.cooldownUntil === 'number' ? state.cooldownUntil : null,
      cooldownRemainingMs: typeof state?.cooldownUntil === 'number'
        ? Math.max(0, state.cooldownUntil - Date.now())
        : 0,
      lastFailureKind: state?.lastFailureKind ?? null,
      // 1.40.0：**压缩进行中的可见进度**。
      // 现场（session-3ddd97d9）：一次 pre-step 压缩阻塞 753 秒，期间界面/上下文里
      // 没有任何"正在压缩"的痕迹，用户只能看到"卡住"。这里给出开始时刻与已耗时，
      // 让 `get` RPC（设置页/面板）能显示「压缩中，已 N 秒」。
      compactionInProgress: state?.compactionStartedAt === null || state?.compactionStartedAt === undefined
        ? null
        : {
          startedAt: state.compactionStartedAt,
          elapsedMs: Math.max(0, Date.now() - state.compactionStartedAt),
          phase: state.compactionPhase ?? 'pre-step',
        },
    };
  }

  /**
   * 只做决策、不执行（供 RPC、手动压缩门控与单测使用）。
   *
   * 压力取「tokenMeter 估算」与「提供方实测 prompt 大小」的**较大值**：
   * 估算的 usage 锚点失效时会退回 `chars/4` 启发式（中文/JSON 低估），
   * 若只信估算，会话实测已经 1.04M 而判定仍低于 838,860，就会一直不压。
   * 取大只会让压缩更早发生，不会更晚。
   *
   * @param {any} agent - Agent。
   * @returns {object} `resolveTier` 的决策 + 诊断字段。
   */
  function decide(agent) {
    const measured = measure(agent);
    if (measured === undefined) {
      return { tier: TIER.NONE, reason: REASON.NO_MEASUREMENT, ratio: null, window: null };
    }
    const estimated = measured.totalTokens;
    const provider = measured.providerPressureTokens;
    let effective = estimated;
    let pressedBy = 'estimate';
    if (typeof provider === 'number' && Number.isFinite(provider) && provider > 0) {
      if (typeof effective !== 'number' || provider > effective) {
        effective = provider;
        pressedBy = 'provider';
      }
    }
    const decision = resolveTier({ ...measured, totalTokens: effective, ...tierOptions(agent) });
    const result = {
      ...decision,
      measuredTokens: typeof estimated === 'number' ? estimated : null,
      providerPressureTokens: typeof provider === 'number' ? provider : null,
      baselineKind: measured.baselineKind ?? null,
      pressedBy,
    };
    // 估算明显低于实测：告警一次（每个 agent 一条），这是「usage 锚点失效」的唯一可查信号。
    if (
      pressedBy === 'provider'
      && typeof estimated === 'number'
      && provider > estimated * 1.05
      && agent !== undefined
      && agent !== null
      && !pressureWarned.has(agent)
    ) {
      pressureWarned.add(agent);
      log(
        'warn',
        `[dsh-session-enhance/compact] token estimate ${estimated} is below the provider-reported `
          + `prompt ${provider} (baseline=${measured.baselineKind ?? 'unknown'}); `
          + 'using the provider value for pressure decisions',
      );
    }
    return result;
  }

  /**
   * 以「本插件」身份调用 compaction 引擎（守卫据此放行）。
   *
   * @param {any} engine - compaction 服务。
   * @param {any} agent - Agent。
   * @param {string} trigger - `pressure` / `context-overflow`。
   * @param {AbortSignal} [signal] - 取消信号。
   * @returns {Promise<any>} 官方返回值。
   */
  async function callEngine(engine, agent, trigger, signal) {
    // 1.38.0 原本给单次尝试加了 120s 墙钟上限；1.39.1 按用户要求**撤掉**。
    //
    // 为什么撤：大会话的正常压缩本来就可能要几分钟——session-6b630cba 在 2026-12-03 09:27:34
    // 成功的那次耗时 **341 秒**（界面显示的「时长 341,486 毫秒」）。120s 会把这种**正常但慢**
    // 的压缩误杀成失败，反而制造新的失败面。
    //
    // 保留的规则（它不缩短单次尝试，只防"失败后再叠加"）：
    // - 只有**快速失败**（< 5s，典型是立即返回的 429/503）才退避重试；
    // - 一次尝试已经耗掉 ≥ 5 秒才失败的，说明上游在挂或半死，**不再重试**——
    //   否则 6 分钟的等待会被重试放大成 18 分钟（1.38.0 观测到的现场）。
    // - 外部 `signal` 原样转发：用户中止 / 回合取消照旧立刻生效，不额外加超时。
    const attempts = TRANSIENT_RETRY_ATTEMPTS;
    const startedAll = Date.now();
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const attemptStarted = Date.now();
      pluginCallDepth += 1;
      try {
        return await engine.compactIfNeeded(agent, trigger, signal);
      } catch (error) {
        lastError = error;
        const elapsed = Date.now() - attemptStarted;
        const transient = isTransientUpstreamFailure(error);
        const slow = elapsed >= SLOW_FAILURE_MS;
        if (signal?.aborted === true || attempt >= attempts) throw error;
        if (!transient) throw error;
        if (slow) {
          // 慢失败：上游可能在挂。重试只会成倍放大等待时间，直接抛出交上层降级。
          log(
            'warn',
            `[dsh-session-enhance/compact] compaction attempt failed after ${Math.round(elapsed / 1000)}s `
              + `(${messageOf(error).slice(0, 120)}); not retrying a slow failure`,
          );
          throw error;
        }
        const waitMs = retryBackoffMs({ attempt });
        log(
          'warn',
          `[dsh-session-enhance/compact] compaction hit a transient upstream failure `
            + `(${messageOf(error).slice(0, 120)}); retrying in ${waitMs} ms `
            + `(attempt ${attempt}/${attempts}, total ${Math.round((Date.now() - startedAll) / 1000)}s)`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      } finally {
        pluginCallDepth -= 1;
      }
    }
    throw lastError;
  }

  /**
   * 执行一次自动分级决策（L1 / L2）。
   *
   * @param {any} agent - Agent。
   * @param {AbortSignal} [signal] - 取消信号。
   * @returns {Promise<object>} 决策结果（测试可断言）。
   */
  /**
   * 1.40.0：读当前回合号（拿不到返回 null）。
   *
   * 用于「同一回合最多压一次」的判定：回合号来自运行时投影，压缩/重启后仍然单调。
   *
   * @param {any} agent - Agent。
   * @returns {number | null} 回合号。
   */
  function currentTurnOf(agent) {
    try {
      const agents = serviceOf(ctx, 'agents');
      if (typeof agents?.turnBoundaryOf !== 'function') return null;
      const boundary = agents.turnBoundaryOf(agent?.session);
      return typeof boundary?.turn === 'number' ? boundary.turn : null;
    } catch {
      return null;
    }
  }

  /**
   * 1.40.0：压力是否已经接近窗口上限（该当场压、不能再推迟）。
   *
   * 判据用决策里的 `ratio`（已把提供方上报的 prompt 压力算进去）。越过
   * {@link DEFER_COMPACT_RATIO} 就是"这次请求真有溢出风险"。
   * 拿不到比例时**按"接近溢出"处理**——保守：宁可当场压，也不要让请求 400。
   *
   * @param {object} decision - 本轮决策。
   * @returns {boolean} true = 必须当场压。
   */
  function nearOverflow(decision) {
    const ratio = decision?.ratio;
    if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return true;
    return ratio >= DEFER_COMPACT_RATIO;
  }

  async function runAutoTier(agent, signal, phase = 'pre-step') {
    const decision = decide(agent);
    if (agent !== undefined && agent !== null) {
      const state = autoStateOf(agent);
      state.lastDecision = decision;
    }
    // 每次决策都留痕（无动作走 debug，有动作走 info）：这是「为什么这一轮没压」的唯一
    // 事后证据——真实事故里插件静默不压，宿主日志又不落盘，只能靠内存里的 lastDecision。
    log(
      decision.tier === TIER.NONE ? 'debug' : 'info',
      `[dsh-session-enhance/compact] decision tier=${decision.tier} reason=${decision.reason ?? '-'} `
        + `total=${decision.totalTokens ?? '?'} (measured=${decision.measuredTokens ?? '?'}, `
        + `provider=${decision.providerPressureTokens ?? '?'}, baseline=${decision.baselineKind ?? '?'}, `
        + `pressedBy=${decision.pressedBy ?? '?'}) `
        + `compactThreshold=${decision.compactThresholdTokens ?? '?'}`,
    );

    if (decision.tier !== TIER.COMPACT && agent !== undefined && agent !== null) {
      // 压力已经跌破压缩阈值：先前「推迟未兑现」的标记没有意义了。
      autoStateOf(agent).deferredPending = false;
    }

    if (decision.tier === TIER.COMPACT) {
      const engine = engineFor(ctx, agent, log);
      if (typeof engine?.compactIfNeeded !== 'function') {
        journal.write('l2-no-engine', { candidates: describeEngineCandidates(ctx, agent) });
        return { ...decision, reason: REASON.NO_COMPACTION };
      }
      const state = autoStateOf(agent);
      // 1.40.0：**压缩时机与次数闸门**（治"卡住"的两个真源头）。
      //
      // ① 推迟：`agent/pre-step` 阶段只有压力越过保命线（`DEFER_COMPACT_RATIO`）才当场压；
      //    否则推迟到 `agent/turn-stopping`——那里是回合间隙，不会挡住用户消息。
      // ② 限次：同一回合最多压 `MAX_COMPACT_PER_TURN` 次，避免"压完不够再压"把回合吃满
      //    （现场 turn 88 连压 3 次共约 22 分钟）。
      const turn = currentTurnOf(agent);
      const sameTurn = state.compactTurn !== null && state.compactTurn === turn;
      if (sameTurn && (state.compactCount ?? 0) >= MAX_COMPACT_PER_TURN) {
        return recordDecision(agent, { ...decision, reason: REASON.COMPACT_LIMIT_PER_TURN });
      }
      // 1.42.0：确定性失败后的冷却期——冷却中不再自动重试，也不再「推迟」。
      //
      // 熔断原本按「回合」重置（onStatus idle），而确定性失败（输出上限/栈溢出/协议错误）
      // 每个回合都会以同样的方式失败：现场 session-333917ef 试了 12 次、烧掉 72 分钟。
      // 冷却期内直接返回 COOLDOWN（原因写回 lastDecision，面板/RPC 可读）；手动压缩不受限。
      // 必须放在「推迟」判定之前：否则 pre-step 会先把原因记成 DEFERRED，掩盖真正的闸门。
      const now = Date.now();
      if (state.cooldownUntil !== null && Number.isFinite(state.cooldownUntil)) {
        if (now < state.cooldownUntil) {
          return recordDecision(agent, {
            ...decision,
            reason: REASON.COOLDOWN,
            cooldownUntil: state.cooldownUntil,
            cooldownRemainingMs: state.cooldownUntil - now,
          });
        }
        // 冷却结束：当作全新开始（失败计数清零，允许再试）。
        state.cooldownUntil = null;
        state.lastFailureKind = null;
        state.failures = 0;
        state.breakerOpen = false;
        state.warned = false;
        log('info', '[dsh-session-enhance/compact] compaction cooldown elapsed; retrying the automatic compaction');
      }
      // 1.41.0：推迟必须**有兑现机会**才成立。两种情况下不再推迟：
      //  - `providerOverflow`：提供方已经确认上下文超限（收到 CONTEXT_WINDOW_EXCEEDED）。
      //    现场：失败后三个回合 51 次超限重试，pre-step 每轮都推迟到 turn-stopping，
      //    而回合都被用户中止 → turn-stopping 不压（signal.aborted 直接 return）→
      //    永远不压、每个请求都 400。
      //  - `deferredPending`：上一轮已经推迟，但那次回合没走到 turn-stopping（被中止/异常）。
      //    再不压，压力只会原地踏步。
      const overflowConfirmed = state.providerOverflow === true;
      const deferredCarry = state.deferredPending === true;
      if (
        phase !== 'turn-stopping'
        && !nearOverflow(decision)
        && !overflowConfirmed
        && !deferredCarry
      ) {
        state.deferredPending = true;
        return recordDecision(agent, { ...decision, reason: REASON.DEFERRED_TO_TURN_STOPPING, deferred: true });
      }
      if (overflowConfirmed || deferredCarry) {
        log(
          'info',
          '[dsh-session-enhance/compact] not deferring compaction '
            + `(providerOverflow=${overflowConfirmed}, deferredCarry=${deferredCarry})`,
        );
      }
      // 走到这里就是要真的压：清掉「推迟未兑现」标记（本轮就是兑现机会）。
      state.deferredPending = false;
      // 熔断：连续失败达到上限后不再尝试，直到压缩成功、新一轮开始或手动压缩成功。
      if (state.breakerOpen) {
        return recordDecision(agent, { ...decision, reason: REASON.BREAKER_OPEN });
      }
      try {
        // 1.40.0：打点「压缩开始」，结束（成功/失败）时清掉。供 statusFor 显示已耗时。
        state.compactionStartedAt = Date.now();
        state.compactionPhase = phase;
        log(
          'info',
          '[dsh-session-enhance/compact] compaction starting (phase=' + phase
            + ', ratio=' + formatRatio(decision.ratio) + ') —— 深度压缩可能耗时数分钟',
        );
        journal.write('l2-start', {
          // 1.42.0：l2-* 以前没有 sessionId，事后完全无法把失败归因到会话（现场吃过亏）。
          sessionId: sessionIdOf(agent),
          phase,
          ratio: decision.ratio ?? null,
          totalTokens: decision.totalTokens ?? null,
          providerPressure: decision.providerPressureTokens ?? null,
          summaryEffort: summaryEffortSetting(),
        });
        compactStats.l2Attempts += 1;
        // 1.34.0：上一次压缩被判定「不足」（压完仍高于 L1 阈值）→ 这次直接用更强的
        // context-overflow 路径（它保留节点更少、必然能选出更大范围），
        // 而不是再来一次温和的 pressure（那样只会重复压掉一小段）。
        let result;
        if (state.forceOverflowNext === true) {
          log('info', '[dsh-session-enhance/compact] previous compaction was insufficient; using the context-overflow path');
          result = await callEngine(engine, agent, 'context-overflow', signal);
          state.forceOverflowNext = false;
        } else {
          // 官方实现：先修剪全部可剪工具结果，再摘要最旧范围 —— 同一事务，一次断点。
          result = await callEngine(engine, agent, 'pressure', signal);
        }
        // 官方压力路径会用自己的 `tokenMeter.measure()` 再判一次阈值。那个估算在
        // usage 锚点失效后会低估（中文/JSON），于是「插件判定该压、引擎却判定没到阈值」
        // → 返回 null 什么都不写。此时用提供方上报的真实 prompt 大小兜底：既然真的超了，
        // 就走不看阈值的 `context-overflow` 路径（它只保留最后一个节点，必然能选出范围）。
        if (result === null || result === undefined) {
          const providerPressure =
            typeof decision.providerPressureTokens === 'number' ? decision.providerPressureTokens : null;
          const threshold =
            typeof decision.compactThresholdTokens === 'number' ? decision.compactThresholdTokens : null;
          if (providerPressure !== null && threshold !== null && providerPressure >= threshold) {
            log(
              'warn',
              '[dsh-session-enhance/compact] engine pressure compaction was a no-op while the provider '
                + `reports ${providerPressure} tokens (threshold ${threshold}); forcing a context-overflow compaction`,
            );
            const forced = await callEngine(engine, agent, 'context-overflow', signal);
            if (forced !== null && forced !== undefined) result = forced;
          }
        }
        state.failures = 0;
        state.breakerOpen = false;
        state.warned = false;
        // 1.42.0：成功一次就把冷却与失败类别一起清掉（否则 statusFor 会一直显示上次的失败类别）。
        state.cooldownUntil = null;
        state.lastFailureKind = null;
        // 1.41.0：成功一次就清掉「提供方确认超限」标记。
        state.providerOverflow = false;
        // 1.40.0：记「本回合压过一次」，同回合第二次会被闸门挡下。
        if (state.compactTurn !== turn) {
          state.compactTurn = turn;
          state.compactCount = 0;
        }
        state.compactCount += 1;
        // 1.40.0：清掉「压缩进行中」打点（成功路径）。
        state.compactionStartedAt = null;
        state.compactionPhase = null;
        const compacted = result !== null && result !== undefined;
        // 1.34.0：**压缩效果校验**。`compacted: true` 只代表引擎写了 checkpoint，
        // 不代表真的把压力降下来了——真实会话里出现过"压了 3 次仍在阈值以上"：
        // 每次只 shadow 掉很小一段，下一回合又触发，白白重放历史。
        // 这里压完立刻再测一次：仍 ≥ L1 阈值就记为 insufficient，下一次直接用
        // `context-overflow` 路径（它保留节点更少、必然能选出更大范围），而不是继续走温和的 pressure。
        let afterTokens = null;
        if (compacted) {
          try {
            const recheck = measure(agent);
            afterTokens = typeof recheck?.totalTokens === 'number' ? recheck.totalTokens : null;
          } catch {
            afterTokens = null;
          }
        }
        const pruneThreshold = typeof decision.pruneThresholdTokens === 'number' ? decision.pruneThresholdTokens : null;
        const insufficient =
          compacted && afterTokens !== null && pruneThreshold !== null && afterTokens >= pruneThreshold;
        if (compacted) {
          const items = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0;
          compactStats.l2Successes += 1;
          compactStats.lastSuccessAt = Date.now();
          journal.write('l2-done', {
            sessionId: sessionIdOf(agent),
            phase,
            shadowed: items,
            shadowedTokens: result.shadowedTokenCount ?? null,
            afterTokens,
            insufficient,
          });
          log(
            'info',
            `[dsh-session-enhance/compact] L2 compact at ${formatRatio(decision.ratio)}: shadowed ${items} nodes (~${result.shadowedTokenCount ?? 0} tokens)`
              + (afterTokens === null ? '' : `; after=${afterTokens} tokens`)
              + (insufficient ? ' — still above the prune threshold (insufficient)' : ''),
          );
        }
        if (insufficient) {
          // 下次直接走 overflow 路径（更强），并在同一次调用里先尝试一次。
          state.forceOverflowNext = true;
          log(
            'warn',
            '[dsh-session-enhance/compact] compaction was insufficient: '
              + `still ${afterTokens} tokens (prune threshold ${pruneThreshold}); `
              + 'the next attempt will use the context-overflow path (larger range)',
          );
        } else if (compacted) {
          state.forceOverflowNext = false;
        }
        return recordDecision(agent, { ...decision, compacted, afterTokens, insufficient });
      } catch (error) {
        // 1.39.0：**上游不可用时降级为"无模型压缩"**。
        //
        // 摘要必须调模型，所以 503/429/网络故障时 L2 注定失败。但官方 pruner 是
        // `Replay-safe, model-free` 的——它只替换工具结果文本，不调模型。
        // 现场（session-6b630cba）：一次 503 让压缩连挂 6-10 分钟、29 次 end 里 14 次失败，
        // 上下文一路涨到溢出、主请求再被 retry 风暴锁死。
        //
        // 所以这里补一条**保命路径**：摘要失败但现场确实超阈值时，用更激进的目标
        // （压到 compactThreshold 的 70%）多剪一轮工具结果。剪不掉正在用的对话文本，
        // 但通常能立刻腾出几十到上百 K token，让会话继续跑，而不是原地失败。
        const recovered = await emergencyPrune(agent, decision);
        noteFailure(error, { phase, sessionId: sessionIdOf(agent), scope: 'l2' });
        // 1.42.0：区分「暂时性」（429/503/连接/超时，下一轮值得再试）与「确定性」
        // （输出上限、栈溢出、协议/配置错误——同样的输入重试必然同样失败）。
        // 确定性失败设冷却，避免「每个回合重试一次、每次几分钟」的长时间空转
        // （现场 session-333917ef：12 次尝试 / 10 次失败 / 累计 72 分钟）。
        const transient = isTransientUpstreamFailure(error);
        const aborted = signal?.aborted === true || /abort|cancel/i.test(messageOf(error));
        const failureKind = transient ? 'transient' : aborted ? 'aborted' : 'deterministic';
        state.lastFailureKind = failureKind;
        if (failureKind === 'deterministic') {
          state.cooldownUntil = Date.now() + DETERMINISTIC_FAILURE_COOLDOWN_MS;
        }
        journal.write('l2-failed', {
          sessionId: sessionIdOf(agent),
          phase,
          message: messageOf(error).slice(0, 300),
          code: describeFailure(error).code,
          maxTokens: isMaxTokensFailure(error),
          stackOverflow: isStackOverflowError(error),
          failureKind,
          cooldownMs: failureKind === 'deterministic' ? DETERMINISTIC_FAILURE_COOLDOWN_MS : null,
          emergencyPruned: recovered.pruned ?? 0,
        });
        // 注意：**即使应急修剪成功，也要计入失败**——摘要确实失败了，熔断计数必须继续走，
        // 否则"上游一直 503"会被误判成健康。应急修剪只是给会话争取时间，不改变失败事实。
        state.failures += 1;
        // 1.40.0：清掉「压缩进行中」打点（失败路径，否则面板会永远显示"压缩中"）。
        state.compactionStartedAt = null;
        state.compactionPhase = null;
        if (recovered.pruned > 0) {
          log(
            'warn',
            `[dsh-session-enhance/compact] 摘要失败，已降级为无模型应急修剪：`
              + `${recovered.pruned} 条工具结果（~${recovered.charsRemoved} 字符）；`
              + `原因：${messageOf(error).slice(0, 140)}`,
          );
        }
        log(
          'debug',
          `[dsh-session-enhance/compact] L2 compaction threw ${error?.name ?? 'Error'}: ${messageOf(error)}`
            + `${typeof error?.stack === 'string' ? `\n${error.stack}` : ''}`,
        );
        if (failureKind === 'deterministic') {
          log(
            'warn',
            '[dsh-session-enhance/compact] compaction hit a deterministic failure '
              + `(${messageOf(error).slice(0, 160)}); pausing automatic compaction for `
              + `${Math.round(DETERMINISTIC_FAILURE_COOLDOWN_MS / 60_000)} minutes `
              + '(manual compaction is still available)',
          );
        }
        if (state.failures >= DEFAULT_AUTO_FAILURE_LIMIT && !state.breakerOpen) {
          state.breakerOpen = true;
          if (!state.warned) {
            state.warned = true;
            log(
              'warn',
              `[dsh-session-enhance/compact] auto compaction paused after ${state.failures} consecutive failures (${messageOf(error)})`
                + `${failureKind === 'deterministic' ? '; cooling down' : '; it will retry in the next turn'}`,
            );
          }
        }
        throw error;
      }
    }

    if (decision.tier === TIER.PRUNE) {
      const pruner = agentService(ctx, agent, 'toolResultPruner');
      if (typeof pruner?.pruneSession !== 'function') {
        return { ...decision, reason: REASON.NO_PRUNER };
      }
      // 按需修剪：从新到旧剪，压力降回阈值以下就停（而不是把所有超预算结果一次剪光）。
      const outcome = pruneWith(pruner, agent, decision);
      if (agent !== undefined && agent !== null) autoStateOf(agent).lastPruned = outcome.pruned;
      if (outcome.pruned > 0) {
        log(
          'info',
          `[dsh-session-enhance/compact] L1 prune at ${formatRatio(decision.ratio)}: ${outcome.pruned} tool results (~${outcome.charsRemoved} chars, ${outcome.selective ? 'newest-first' : 'all'})`,
        );
      }
      return { ...decision, pruned: outcome.pruned, charsRemoved: outcome.charsRemoved };
    }

    return decision;
  }

  /**
   * `agent/pre-step` 监听：开关打开时执行 L1/L2，然后继续下一步。
   *
   * @param {any} payload - 事件载荷。
   * @param {() => Promise<any>} next - waterfall 的下一步。
   * @returns {Promise<any>} 决策。
   */
  async function onPreStep(payload, next) {
    try {
      const agent = payload?.agent;
      // 无论开关开不开，都先把「自动压缩守卫」装上：开关关闭时官方自动压缩必须真正停手。
      if (agent !== undefined && agent !== null) guardForAgent(agent);
      if (readAutoCompact() === true && payload?.signal?.aborted !== true) {
        // 1.40.0：pre-step 只做「保命压缩」，其余推迟到 turn-stopping（见 runAutoTier 的闸门）。
        await runAutoTier(agent, payload?.signal, 'pre-step');
      }
    } catch (error) {
      // 宿主不兜异常：这里吞掉，保证整轮照常发请求。
      log('warn', `[dsh-session-enhance/compact] auto compaction failed: ${messageOf(error)}; continuing the turn`);
      if (typeof error?.stack === 'string') log('debug', error.stack);
    }
    return next();
  }

  /**
   * `agent/request-error` 监听：L3 溢出恢复。
   *
   * 这是**被动安全网**，与 `autoCompact` 开关无关：即使主动自动压缩被关闭，
   * 提供方确认溢出后也应先压缩再重试，而不是把红色报错直接丢给用户
   * （对齐 Claude Code 的 Reactive Compact / 错误扣留）。
   *
   * 判据是 {@link isOverflowFailure}：**不只看 code**。真实日志里同一类超限
   * 至少两种 code（`CONTEXT_WINDOW_EXCEEDED` 与 `INVALID_REQUEST`），只看 code
   * 会把 `Input too long: model limit … requested …` 这类文案漏掉。
   *
   * 事件用 `prepend` 注册：`llm-retry` 的 `mode: "always"` 等监听器也可能处理
   * 同一个失败，抢占顺序不对时溢出恢复会被挤到后面甚至不被执行（真实事故里
   * `CONTEXT_WINDOW_EXCEEDED` 之后只看到 `llm/retry` 重试、没有任何压缩尝试）。
   *
   * @param {any} payload - 事件载荷。
   * @param {() => Promise<any>} next - waterfall 的下一步。
   * @returns {Promise<any>} 决策。
   */
  async function onRequestError(payload, next) {
    try {
      const failure = payload?.failure;
      if (!isOverflowFailure(failure)) return next();
      if (payload?.signal?.aborted === true) return next();
      const agent = payload?.agent;
      if (agent === undefined || agent === null) return next();
      const facts = describeFailure(failure);
      log(
        'info',
        `[dsh-session-enhance/compact] overflow failure recognized (code=${facts.code ?? '?'}`
          + `${facts.status === null ? '' : `, status=${facts.status}`}): ${facts.message}`,
      );
      // 分块摘要兜底要装在「这个 agent 可见」的引擎实例上；手动/自动路径都在这里补一次。
      ensureSummarizer(agent);
      // 1.41.0：无论本次压缩能不能跑，都记下「提供方已确认超限」——
      // 它会让下一次 pre-step 不再把压缩推迟到 turn-stopping（见 runAutoTier 闸门）。
      const state = autoStateOf(agent);
      state.providerOverflow = true;
      state.deferredPending = false;
      const engine = engineFor(ctx, agent, log);
      if (typeof engine?.compactIfNeeded !== 'function') return next();
      const retries = overflowRetries.get(agent) ?? 0;
      if (retries >= DEFAULT_MAX_OVERFLOW_RETRIES) return next();
      const generation = agent.session?.surface?.replaceGeneration;
      try {
        // callEngine：带暂时性上游失败的有界退避重试（摘要调用本身不会被 llm-retry 重试）。
        await callEngine(engine, agent, 'context-overflow', payload.signal);
      } catch (error) {
        overflowStats.failed += 1;
        overflowStats.lastError = messageOf(error).slice(0, 300);
        const description = describeFailure(error);
        log(
          'warn',
          `[dsh-session-enhance/compact] overflow recovery failed (code=${description.code ?? '?'}): ${description.message}`,
        );
        if (typeof error?.stack === 'string') log('debug', error.stack);
      }
      if (payload.signal?.aborted === true) return next();
      const nextGeneration = agent.session?.surface?.replaceGeneration;
      if (typeof generation !== 'number' || typeof nextGeneration !== 'number' || nextGeneration <= generation) {
        return next();
      }
      overflowRetries.set(agent, retries + 1);
      // 溢出压缩成功说明摘要链路是通的：清掉主动自动压缩的熔断计数。
      resetAutoFailures(agent);
      log('info', '[dsh-session-enhance/compact] L3 context-overflow recovery: retrying the request');
      return { kind: 'retry' };
    } catch (error) {
      log('warn', `[dsh-session-enhance/compact] overflow recovery crashed: ${messageOf(error)}`);
      if (typeof error?.stack === 'string') log('debug', error.stack);
      return next();
    }
  }

  /**
   * `agent/status` 监听：agent 空闲（一轮结束）时清掉溢出计数与熔断状态。
   *
   * 熔断按「轮」重置而不是永久关闭：同一轮里最多尝试 3 次，避免真实事故里
   * 「每步重试、一轮 34 次摘要失败」的浪费；下一轮仍给一次重新开始的机会。
   *
   * 1.42.0：**暂时性失败才按轮重置**。确定性失败（输出上限/栈溢出/协议错误）
   * 下一轮会以同样方式失败——现场 session-333917ef 正是靠这个「每轮重置」烧掉了
   * 12 次尝试 / 72 分钟。确定性失败保留冷却与熔断；手动压缩不受影响。
   *
   * @param {any} payload - 事件载荷。
   * @returns {void}
   */
  function onStatus(payload) {
    try {
      if (payload?.status !== 'idle' || payload?.agent === undefined) return;
      overflowRetries.delete(payload.agent);
      const state = autoStates.get(payload.agent);
      if (state === undefined) return;
      if (state.lastFailureKind === 'deterministic') {
        // 冷却期内保持熔断，不重置。
        return;
      }
      resetAutoFailures(payload.agent);
    } catch {
      // 忽略。
    }
  }

  /**
   * 当前会话是否有**开放的 turn**。
   *
   * ## 为什么修剪必须先问这一句
   *
   * 修剪的落库协议是「追加 `compaction/prune` + 追加 `tool/result(surfaceOp: replace)`」。
   * DSH 的重放校验器对 surface 替换有一条硬规则：
   *
   * ```
   * if (openTurn === null) throw new SessionFormatError('tool/result replacement is outside an open turn')
   * ```
   *
   * 也就是说，**替换事件必须落在开放 turn 之内**。而修剪并不总在 turn 内发生：
   * 手动压缩 / `/compact`、以及 turn 刚被用户取消之后的尾巴，都可能落在 `turn/end` 之后。
   * 一旦在 turn 外 append，日志就永久损坏 —— 之后 `readSession` / `readSurface`
   * 全部失败，**会话历史再也读不出来、会话也无法冷恢复**（真实事故 2026-11-13：
   * 7 对 prune+replace 落在 `turn/end turn=11` 之后，整份日志被判 corrupt）。
   *
   * 判断走官方投影 `agents.turnBoundaryOf(session).openTurnStartSeq`：非 null 即 turn 开放。
   * 服务缺失（老版本 DSH / 离线测试）时返回 `true` —— 保持旧行为，不因为判断不了就停掉修剪。
   *
   * @param {any} agent - Agent。
   * @returns {boolean} 有开放 turn 时 true。
   */
  function isTurnOpen(agent) {
    const agents = serviceOf(ctx, 'agents');
    if (typeof agents?.turnBoundaryOf !== 'function') return true;
    try {
      const boundary = agents.turnBoundaryOf(agent?.session);
      return typeof boundary?.openTurnStartSeq === 'number';
    } catch {
      return true;
    }
  }

  /**
   * 修剪一次工具结果：优先按需（新到旧、省够就停），前提缺失时回退官方全量修剪。
   *
   * **turn 不开放时一律不剪**（连官方回退也不走）：两条路径都会 append surface 替换，
   * 在 turn 外落库就是损坏日志。见 `isTurnOpen` 的说明。
   *
   * @param {any} pruner - `toolResultPruner` 服务。
   * @param {any} agent - Agent（`pruneWith` 需要它的 session 与 turn 边界）。
   * @param {object} [decision] - 决策（带 `totalTokens` / `pruneThresholdTokens` 时启用按需模式）。
   * @returns {{ pruned: number, charsRemoved: number, selective: boolean, skippedOutsideTurn?: boolean }} 结果。
   */
  function pruneWith(pruner, agent, decision) {
    const session = agent?.session;
    if (!isTurnOpen(agent)) {
      log(
        'warn',
        '[dsh-session-enhance/compact] prune skipped: no open turn ' +
          '(a surface replacement written outside a turn corrupts the session log)',
      );
      return { pruned: 0, charsRemoved: 0, selective: true, skippedOutsideTurn: true };
    }
    const meter = serviceOf(ctx, 'tokenMeter');
    const total = typeof decision?.totalTokens === 'number' ? decision.totalTokens : undefined;
    const threshold =
      typeof decision?.pruneThresholdTokens === 'number' ? decision.pruneThresholdTokens : undefined;
    if (total !== undefined && threshold !== undefined) {
      const selective = pruneSelective({
        pruner,
        meter,
        session,
        neededTokens: Math.max(1, total - threshold),
        log,
      });
      if (selective !== null) return selective;
    }
    // 回退：官方一趟扫描（把所有超预算工具结果一起替换）。
    const result = pruner.pruneSession(session);
    return {
      pruned: Array.isArray(result?.pruned) ? result.pruned.length : 0,
      charsRemoved: typeof result?.charsRemoved === 'number' ? result.charsRemoved : 0,
      selective: false,
    };
  }

  /**
   * 应急硬压：摘要在上游不可用时，用**更激进的目标**再做一轮无模型修剪（1.39.0）。
   *
   * 目标取 `compactThresholdTokens × 0.7`（而不是 L1 的 prune 阈值）——要明显压过头一点，
   * 因为下一步没有摘要会继续降；压太多没有意义，所以仍以"够用"为准。
   *
   * @param {any} agent - Agent。
   * @param {object} decision - 本轮决策（带阈值）。
   * @returns {{ pruned: number, charsRemoved: number }} 结果；不可用时全 0。
   */
  async function emergencyPrune(agent, decision) {
    try {
      if (agent === undefined || agent === null) return { pruned: 0, charsRemoved: 0 };
      const pruner = agentService(ctx, agent, 'toolResultPruner');
      if (typeof pruner?.pruneSession !== 'function') return { pruned: 0, charsRemoved: 0 };
      const meter = serviceOf(ctx, 'tokenMeter');
      if (typeof meter?.measure !== 'function') return { pruned: 0, charsRemoved: 0 };
      const measured = meter.measure(agent.session);
      const total = typeof measured?.totalTokens === 'number' ? measured.totalTokens : null;
      if (total === null) return { pruned: 0, charsRemoved: 0 };
      const compactThreshold =
        typeof decision?.compactThresholdTokens === 'number' ? decision.compactThresholdTokens : null;
      // 目标：压到 compact 阈值的 70%（明显低于当前压力，但不过度）。
      const target = compactThreshold === null
        ? Math.floor(total * 0.5)
        : Math.max(1, Math.floor(compactThreshold * 0.7));
      const neededTokens = Math.max(1, total - target);
      const selective = pruneSelective({
        pruner,
        meter,
        session: agent.session,
        neededTokens,
        log,
      });
      if (selective !== null) return { pruned: selective.pruned ?? 0, charsRemoved: selective.charsRemoved ?? 0 };
      const result = pruner.pruneSession(agent.session);
      return {
        pruned: Array.isArray(result?.pruned) ? result.pruned.length : 0,
        charsRemoved: typeof result?.charsRemoved === 'number' ? result.charsRemoved : 0,
      };
    } catch (error) {
      log('debug', `[dsh-session-enhance/compact] 应急修剪失败（忽略）：${messageOf(error)}`);
      return { pruned: 0, charsRemoved: 0 };
    }
  }

  /**
   * 手动压缩前的浅层批量修剪（L1）。供手动按钮与 `/compact` 之前调用。
   *
   * @param {any} agent - Agent。
   * @param {object} [decision] - 已算好的决策（省略时用官方全量修剪）。
   * @returns {{ available: boolean, pruned: number, charsRemoved: number, selective?: boolean, error?: string }} 结果。
   */
  function pruneAll(agent, decision) {
    const pruner = agentService(ctx, agent, 'toolResultPruner');
    if (typeof pruner?.pruneSession !== 'function') return { available: false, pruned: 0, charsRemoved: 0 };
    try {
      const outcome = pruneWith(pruner, agent, decision);
      return {
        available: true,
        pruned: outcome.pruned,
        charsRemoved: outcome.charsRemoved,
        selective: outcome.selective,
        ...(outcome.skippedOutsideTurn === true ? { skippedOutsideTurn: true } : {}),
      };
    } catch (error) {
      log('warn', `[dsh-session-enhance/compact] manual prune failed: ${messageOf(error)}`);
      return { available: true, pruned: 0, charsRemoved: 0, error: messageOf(error) };
    }
  }

  /**
   * 手动压缩前的**条件**修剪：只有压力达到 L1 阈值才剪。
   *
   * 这是 5.3.0 修的一个真实缺陷：以前 `pruneAll` 无条件先跑，于是对一个
   * 「没有可压缩历史」的会话点压缩，会先永久剪掉工具结果中间段、再返回 `NO_RANGE`
   * ——压缩没发生，损失发生了。现在低于阈值就跳过修剪，直接交给官方 `compactNow`。
   *
   * @param {any} agent - Agent。
   * @returns {{ available: boolean, pruned: number, charsRemoved: number, skipped: boolean, reason?: string, error?: string }} 结果。
   */
  function pruneIfNeeded(agent) {
    const decision = decide(agent);
    if (decision.tier !== TIER.PRUNE && decision.tier !== TIER.COMPACT) {
      return {
        available: true,
        pruned: 0,
        charsRemoved: 0,
        skipped: true,
        reason: decision.reason ?? REASON.BELOW_PRUNE_RATIO,
      };
    }
    const outcome = pruneAll(agent, decision);
    if (outcome.available === true && outcome.pruned > 0 && agent !== undefined && agent !== null) {
      autoStateOf(agent).lastPruned = outcome.pruned;
    }
    return { ...outcome, skipped: false };
  }

  /**
   * 当前配置与阈值（供 RPC / 设置页展示）。
   *
   * @returns {{
   *   autoCompact: boolean,
   *   pruneRatio: number,
   *   compactRatio: number,
   *   warningRatio: number,
   *   headroomTokens: number,
   *   maxOverflowRetries: number,
   *   autoFailureLimit: number,
   * }} 描述。
   */
  function describe() {
    const options = tierOptions();
    return {
      autoCompact: readAutoCompact() === true,
      pruneRatio: typeof options.pruneRatio === 'number' ? options.pruneRatio : DEFAULT_PRUNE_RATIO,
      compactRatio: typeof options.compactRatio === 'number' ? options.compactRatio : DEFAULT_COMPACT_RATIO,
      warningRatio: DEFAULT_WARNING_RATIO,
      headroomTokens: options.headroomTokens,
      maxOverflowRetries: DEFAULT_MAX_OVERFLOW_RETRIES,
      autoFailureLimit: DEFAULT_AUTO_FAILURE_LIMIT,
      // 1.42.0：摘要 effort 与段摘要输出上限（面板/诊断可回答「这次压缩会怎么调模型」）。
      summaryReasoningEffort: summaryEffortSetting(),
      // 1.43.0：摘要输出预留（对齐 Claude Code 的 reservedTokensForSummary）与窗口比例上限。
      summaryReserveTokens: DEFAULT_SUMMARY_RESERVE_TOKENS,
    };
  }

  /**
   * 软依赖诊断。
   *
   * @returns {object} 诊断。
   */
  /**
   * 读该会话**最近一次压缩失败的原始原因**并分类（1.35.0）。
   *
   * 为什么需要：官方把失败统一成一句「could not produce a useful summary」，但底层原因差别很大——
   * 上游 429/503（等一会再试就行）、上下文超窗（要换更大窗口或先剪枝）、abort（用户自己停的）、
   * 摘要真的没产出（要换摘要模型）。把它们混成一句，用户只能反复点压缩。
   *
   * @param {any} agent - Agent（取 session id）。
   * @returns {Promise<{ kind: string, message: string, advice: string, at: number | null } | undefined>} 诊断；读不到返回 undefined。
   */
  async function lastCompactionError(agent) {
    try {
      const sessionId = agent?.session?.id;
      if (typeof sessionId !== 'string' || sessionId === '') return undefined;
      const query = serviceOf(ctx, 'sessionQuery');
      if (typeof query?.readSession !== 'function') return undefined;
      const log = await query.readSession(sessionId);
      const events = Array.isArray(log?.events) ? log.events : [];
      let last;
      for (const event of events) {
        if (event?.type !== 'compaction/end') continue;
        if (event.data?.error === undefined || event.data?.error === null) continue;
        last = event;
      }
      if (last === undefined) return undefined;
      const message = String(last.data.error);
      // 1.43.0：按 Claude Code / 官方 compaction API 的 stop_reason 口径分类——
      // `max_tokens`（摘要被输出上限截断）与「摘要没产出」的处理建议完全不同：
      // 前者是「输出预算不够」（加大 maxTokens / 降 effort 就能好），后者要换摘要模型。
      const kind = isMaxTokensFailure(message)
        ? 'OUTPUT_CAP'
        : isTransientUpstreamFailure(message)
          ? 'UPSTREAM_TRANSIENT'
          : isOverflowFailure(message)
            ? 'OVERFLOW'
            : /abort|cancel/i.test(message)
              ? 'ABORTED'
              : 'SUMMARY_UNUSABLE';
      const advice = kind === 'OUTPUT_CAP'
        ? '摘要被输出上限截断（推理 token 与正文共用 maxTokens）——把压缩的 maxTokens 调大，或把 summaryReasoningEffort 设为 low/inherit 后再压；插件已对分块段摘要自动降 effort 并放大预算重试一次。'
        : kind === 'UPSTREAM_TRANSIENT'
          ? '模型服务当时不可用（429/5xx）——稍等片刻再点压缩；插件已自带 3 次退避重试，仍失败说明限流窗口较长。'
          : kind === 'OVERFLOW'
            ? '压缩请求本身超过窗口——先减少历史（或调大模型窗口），也可以把 compactRatio 调低一点让它更早触发。'
            : kind === 'ABORTED'
              ? '这一次是用户/客户端中止的，不是失败；需要时重新点一次压缩即可。'
              : '摘要确实没产出可用内容——换一个摘要模型（compaction 的 summarizationModel），或先修剪工具结果再压。';
      return { kind, message: message.slice(0, 300), advice, at: typeof last.time === 'number' ? last.time : null };
    } catch {
      return undefined;
    }
  }

  /**
   * 只读检测某个会话的「压缩锁」（1.43.2）。
   *
   * 官方压缩互斥是**会话级日志标记**：`compaction/start` 未配对且其后没有
   * `session/end-seed` 时，该会话永远压不了（重启也不清除）。这里给 Host 的
   * 压缩失败路径提供准确原因，避免把「自己的残留锁」误报成「进程里有别的压缩」。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {Promise<{ locked: boolean, startSeq: number | null, lastEndSeedSeq: number | null, message: string } | undefined>} 锁状态；读不到日志时 undefined。
   */
  async function inspectLock(sessionId) {
    try {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined;
      const query = serviceOf(ctx, 'sessionQuery');
      if (typeof query?.readSession !== 'function') return undefined;
      const log = await query.readSession(sessionId);
      const events = Array.isArray(log?.events) ? log.events : [];
      const state = inspectCompactionLock(events);
      return { ...state, message: describeCompactionLock(state) };
    } catch {
      return undefined;
    }
  }

  function diag() {
    return {
      ...describe(),
      hasCompaction: typeof serviceOf(ctx, 'compaction')?.compactIfNeeded === 'function',
      hasPruner: typeof serviceOf(ctx, 'toolResultPruner')?.pruneSession === 'function',
      hasTokenMeter: typeof serviceOf(ctx, 'tokenMeter')?.measure === 'function',
      guardedEngines: guardRestorers.length,
      summarizerPatched: summarizerPatches,
      // 1.45.4：被拒绝的嵌套分块次数（正常应恒为 0；非 0 说明又出现了多层 wrapper）。
      chunkedNestedRefused,
      chunkedFallbacks,
      // 1.42.0：压缩尝试计数与**最近一次失败原文**。
      // 以前只有「宿主机日志（不落盘）+ 一句泛化的失败文案」；现在 diag 能直接回答
      // 「失败了几次、最后一次是超窗/栈溢出/输出上限中的哪一种、哪个会话」。
      l2Attempts: compactStats.l2Attempts,
      l2Successes: compactStats.l2Successes,
      l2Failures: compactStats.l2Failures,
      chunkedRuns: compactStats.chunkedRuns,
      chunkedSegmentCalls: compactStats.chunkedSegmentCalls,
      chunkedFailures: compactStats.chunkedFailures,
      singleShotRecoveries: compactStats.singleShotRecoveries,
      // 1.45.7：单次摘要「不可恢复失败」的计数与最近现场。与 chunkedFailures 分开，
      // 才能回答「这次压缩是死在单次请求还是分块阶段」。
      singleShotFailures: compactStats.singleShotFailures,
      lastSingleShotFailure: compactStats.lastSingleShotFailure,
      lastFailure: compactStats.lastFailure,
      lastFailureAt: compactStats.lastFailureAt,
      lastSuccessAt: compactStats.lastSuccessAt,
      lastChunkedAt: compactStats.lastChunkedAt,
      deterministicCooldownMs: DETERMINISTIC_FAILURE_COOLDOWN_MS,
      // 1.41.0：溢出恢复的可观测计数（原来这段完全静默，事后无从判断卡在哪一步）。
      overflowSeen: overflowStats.seen,
      overflowAttempted: overflowStats.attempted,
      overflowFailed: overflowStats.failed,
      // 1.41.2：重入保护错误单独计数（与上游/摘要失败区分，便于一眼定位）。
      overflowReentry: overflowStats.reentry,
      // 1.41.6：引擎返回 null（空转，未写任何事件）的次数，让 diag 一眼可见。
      overflowEmpty: overflowStats.empty,
      overflowLastError: overflowStats.lastError,
      // 1.41.6：压缩诊断日志路径与**真实可用性**（写盘失败后 enabled=false，
      // 此时 path 仍有值但日志已不再记录——分开暴露，避免误读）。
      journalPath: journal.path,
      journalEnabled: journal.enabled(),
      // 1.45.0：摘要输入瘦身的累计效果（回答「压缩前砍掉了多少低密度内容」）。
      shapeRuns: shapeTotals.runs,
      shapeCharsRemoved: shapeTotals.charsRemoved,
      shapeTokensRemoved: shapeTotals.tokensRemoved,
      shapeToolResults: shapeTotals.toolResults,
      shapeToolCalls: shapeTotals.toolCalls,
    };
  }

  /**
   * 取某个 agent 视角下的 compaction 服务（preset 隔离组优先）。
   *
   * @param {any} agent - Agent。
   * @returns {any} compaction 服务或 undefined。
   */
  function compactionFor(agent) {
    return engineFor(ctx, agent, log);
  }

  /**
   * 取某个 agent 视角下的工具结果修剪器（preset 隔离组优先）。
   *
   * @param {any} agent - Agent。
   * @returns {any} 修剪器或 undefined。
   */
  function prunerFor(agent) {
    return agentService(ctx, agent, 'toolResultPruner');
  }

  /**
   * 取某个 agent 视角下的命令服务。
   *
   * @param {any} agent - Agent。
   * @returns {any} commands 服务或 undefined。
   */
  function commandsFor(agent) {
    return agentService(ctx, agent, 'commands');
  }

  /**
   * 注册事件监听；返回卸载函数数组（Cordis 的 ctx.on 本身也会随 fiber 释放）。
   *
   * @returns {Array<() => void>} 卸载函数。
   */
  /**
   * `session/event` 监听：从 `llm/retry` 里识别**不可恢复的上下文超限**并主动压缩（1.37.0）。
   *
   * 为什么必须在这里做：`retryPolicy.mode === "always"` 的部署里，`llm-retry` 会把
   * `CONTEXT_WINDOW_EXCEEDED` 当成普通错误无限重试（实测 1623 次 × 10 秒），而 L3 依赖的
   * `agent/request-error` **不会被触发**——于是"重试风暴"盖住了"该压缩"这件事。
   *
   * 判据与限流：
   * - 只认 `isOverflowFailure(event.data.failure)`（code 或文案命中）；
   * - 同一 agent **每轮最多压 2 次**（retry 循环里压缩是唯一能让下一次请求变小的动作，
   *   但压太频繁会与重试互相打架）；
   * - 压缩失败只记 warn，不影响 retry。
   *
   * @param {any} session - 会话（事件第一个参数）。
   * @param {any} event - 会话事件。
   * @returns {void}
   */
  function onSessionEvent(session, event) {
    try {
      if (event?.type !== 'llm/retry') return;
      const failure = event.data?.failure;
      if (!isOverflowFailure(failure)) return;
      overflowStats.seen += 1;
      const agents = serviceOf(ctx, 'agents');
      const sessionId = String(session?.id ?? '');
      if (sessionId === '') return;
      const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
      if (agent === undefined || agent === null) {
        overflowStats.lastError = 'no live agent for session ' + sessionId;
        return;
      }
      const state = autoStateOf(agent);
      // 1.41.1：**先记「提供方已确认超限」**，再做任何解析。
      // 这一条不依赖能否拿到引擎：即使本次压缩尝试因解析失败而流产，
      // 下一次 pre-step 也会因为 providerOverflow 而不再推迟（见 runAutoTier 闸门）。
      // 现场教训：原来只有「压缩成功」才留下痕迹，解析失败的路径完全静默。
      state.providerOverflow = true;
      state.deferredPending = false;
      const turn = Number(event.data?.turn);
      journal.write('overflow-seen', {
        sessionId,
        turn: Number.isFinite(turn) ? turn : null,
        retry: event.data?.retry ?? null,
        triedThisTurn: state.overflowCompactions ?? 0,
      });
      if (state.lastOverflowTurn !== turn) {
        state.lastOverflowTurn = turn;
        state.overflowCompactions = 0;
      }
      if ((state.overflowCompactions ?? 0) >= 2) return;
      state.overflowCompactions = (state.overflowCompactions ?? 0) + 1;
      log(
        'warn',
        `[dsh-session-enhance/compact] 检测到不可恢复的超限重试（retry=${event.data?.retry ?? '?'}），`
          + `主动压缩一次（本轮第 ${state.overflowCompactions} 次）：${messageOf(failure).slice(0, 160)}`,
      );
      // 1.41.1：**必须把整段压缩推迟到本轮 append 发布之后**。
      //
      // `session/event` 是「post-commit append feed」，监听器在 Session.append 的
      // 发布窗口内同步执行；此时任何 `session.append(...)` 都会被重入保护拒绝：
      //   Error: session append cannot reenter while another append is being published
      // 而 `compactIfNeeded('context-overflow')` 的第一件事就是 pruner.pruneSession() /
      // session.append('compaction/start') —— 于是旧实现每次都在这里抛错，被 catch 成一条
      // 不可见的 warn，现场表现为「51 次 llm/retry、0 次 compaction/start」。
      //
      // 用宏任务（setTimeout 0）推迟：microtask 仍可能在同一个同步发布栈内执行。
      // 注意：**整段**都要推迟（解析/ensureSummarizer/压缩），不能只推迟 compactIfNeeded——
      // pruner.pruneSession 同样会 append。
      const timer = setTimeout(() => {
        pendingOverflowTimers.delete(timer);
        void (async () => {
          overflowStats.attempted += 1;
          journal.write('overflow-attempt', { sessionId, turn: Number.isFinite(turn) ? turn : null });
          try {
            ensureSummarizer(agent);
            const engine = engineFor(ctx, agent, log);
            if (typeof engine?.compactIfNeeded !== 'function') {
              overflowStats.failed += 1;
              overflowStats.lastError = 'no compaction engine resolvable';
              journal.write('overflow-failed', {
                sessionId,
                reason: 'no-engine',
                candidates: describeEngineCandidates(ctx, agent),
              });
              log(
                'warn',
                '[dsh-session-enhance/compact] 超限重试期间拿不到 compaction 引擎；'
                  + '本次溢出恢复跳过（下一次 pre-step 仍会尝试压缩）',
              );
              return;
            }
            // 走 callEngine：它带「暂时性上游失败」的有界退避重试（快速失败最多 3 次）。
            const result = await callEngine(engine, agent, 'context-overflow', undefined);
            const shadowed = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : null;
            // 1.41.4：区分「真的压了」与「引擎空转（返回 null）」——
            // 否则下次再遇到「有 attempt 却没有 compaction/start」，journal 仍然答不上来。
            journal.write('overflow-done', {
              sessionId,
              turn: Number.isFinite(turn) ? turn : null,
              result: result === null || result === undefined ? null : { shadowedNodes: shadowed },
            });
            if (result === null || result === undefined) {
              overflowStats.empty += 1;
              log(
                'warn',
                '[dsh-session-enhance/compact] 超限重试期间的压缩是空转（引擎返回 null，未写任何事件）；'
                  + '下一次 pre-step 会再试',
              );
              return;
            }
            log('info', '[dsh-session-enhance/compact] 超限重试期间已压缩；后续请求会变小');
          } catch (error) {
            overflowStats.failed += 1;
            overflowStats.lastError = messageOf(error).slice(0, 300);
            journal.write('overflow-failed', {
              sessionId,
              reason: isSessionReentryError(error) ? 'reentry' : 'compaction-error',
              message: overflowStats.lastError,
            });
            if (isSessionReentryError(error)) {
              // 单独标出来：这是「监听器还在发布窗口里就写会话」的编程错误，
              // 不是上游/压缩逻辑的问题，绝不能只留一条不可见的 warn。
              // 单独计数，便于下次一眼区分「重入缺陷」与「上游/摘要失败」。
              overflowStats.reentry += 1;
              overflowStats.lastError = 'session append reentry: ' + overflowStats.lastError;
              log(
                'warn',
                '[dsh-session-enhance/compact] 溢出压缩仍在 append 发布窗口内执行，'
                  + '被 Session 重入保护拒绝；这一条是插件缺陷，请反馈：' + messageOf(error),
              );
              return;
            }
            log('warn', `[dsh-session-enhance/compact] 超限重试期间的压缩失败：${messageOf(error)}`);
          }
        })();
      }, 0);
      pendingOverflowTimers.add(timer);
      timer?.unref?.();
    } catch (error) {
      log('debug', `[dsh-session-enhance/compact] session/event 处理失败（忽略）：${messageOf(error)}`);
    }
  }

  /**
   * `agent/turn-stopping` 监听：**回合收尾时补一次自动压缩**（1.36.0）。
   *
   * 现场（session-8ec2b056 / 6b630cba，2026-12-02）：两条会话上下文都到 80%+ 却一直不压。
   * 机制性原因：自动压缩只挂在 `agent/pre-step`——**只有发出模型请求前才会决策**。
   * 而这两条会话大量时间处于「等子智能体回报 / 等用户回复」的空闲态，期间没有任何 pre-step，
   * 于是压力涨上去也不会有一次决策，面板上就一直停在 80%+。
   *
   * 回合收尾正是「即将空闲」的时刻：此时压一次，既不打断正在跑的模型请求，
   * 又能让会话在下一次请求前就已经瘦身。
   *
   * 约束（与 pre-step 共用同一套）：
   * - 只在 `autoCompact` 打开、未被用户中止时动作；
   * - 仍走 `runAutoTier`（含 L1/L2 决策、熔断、失败上限），不新增任何阈值；
   * - 任何异常都吞掉并记 warn——这一段绝不能影响回合正常收尾。
   *
   * @param {any} payload - 事件载荷。
   * @returns {Promise<void>} 完成。
   */
  async function onTurnStopping(payload) {
    try {
      if (readAutoCompact() !== true) return;
      if (payload?.signal?.aborted === true) return;
      const agent = payload?.agent;
      if (agent === undefined || agent === null) return;
      // 1.40.0：回合收尾是深度压缩的主场（不挡用户消息）。
      await runAutoTier(agent, payload?.signal, 'turn-stopping');
    } catch (error) {
      log('warn', `[dsh-session-enhance/compact] turn-stopping compaction failed: ${messageOf(error)}; continuing`);
    }
  }

  function attach() {
    const disposers = [];
    journal.write('attach', {
      autoCompact: readAutoCompact() === true,
      overflowSeen: overflowStats.seen,
    });
    const register = (name, handler, options) => {
      if (typeof ctx?.on !== 'function') return;
      try {
        const dispose = options === undefined ? ctx.on(name, handler) : ctx.on(name, handler, options);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        log('warn', `[dsh-session-enhance/compact] failed to register ${name}: ${messageOf(error)}`);
      }
    };
    // prepend：抢在官方 compaction-basic 的压力 listener 之前装守卫并做分级压缩。
    register('agent/pre-step', onPreStep, { prepend: true });
    // prepend：`llm-retry` 等监听器也可能处理同一个失败，溢出恢复必须跑在它们前面。
    register('agent/request-error', onRequestError, { prepend: true });
    register('agent/status', onStatus);
    // 1.37.0：**绕开 llm-retry 的重试风暴**。
    //
    // 现场（2026-12-03 00:38，session-6b630cba / 8aa0c69b 同时卡死）：上游返回
    // `400 ... more tokens than this model's maximum context length allows`（code
    // `CONTEXT_WINDOW_EXCEEDED`），而 profile 里 `llm-pi-ai` 的 `retryPolicy.mode` 是
    // `always` —— 它把**这个不可恢复的错**当成可重试，10 秒一次重试了 **1623 次**（另一个
    // 会话 649 次），直到用户手动中止。
    //
    // 而 L3 挂在 `agent/request-error` 上：那个事件在 retry 层就被消化掉了，**永远收不到**。
    // 所以这里改为观察 `session/event` 的 `llm/retry`：看到超限就主动压缩一次，
    // 让后续重试的请求真的变小（否则重试一万次也一样超）。
    register('session/event', onSessionEvent);
    // 1.36.0：回合收尾补一次决策——空闲态没有 pre-step，否则压力涨到 80%+ 也不会压。
    register('agent/turn-stopping', onTurnStopping);
    // 1.41.0：**agent 一创建就给它的引擎装上分块摘要兜底**。
    //
    // 原来只在 pre-step / 溢出恢复 / 面板按钮路径上装。用户如果在新进程里**直接输入
    // `/compact`**（命令不经过 agent loop，也不会触发 pre-step），引擎实例可能还没被
    // 打过补丁 → 大会话会走官方单次摘要 → 超窗失败。这里把安装点提前到创建时刻。
    register('agent/created', onAgentCreated);
    // 1.41.0：Host 平面引擎的「就绪即补丁」在 apply 层做（见 installEagerSummarizer），
    // 不放这里：attach() 跑在 ctx.effect 里，effect 内部再 ctx.inject 不是可靠用法。
    // 卸载时恢复被守卫过的引擎方法。
    disposers.push(() => {
      for (const timer of pendingOverflowTimers) {
        try {
          clearTimeout(timer);
        } catch {
          // 忽略。
        }
      }
      pendingOverflowTimers.clear();
      for (const restore of guardRestorers.splice(0)) {
        try {
          restore();
        } catch {
          // 忽略。
        }
      }
    });
    return disposers;
  }

  /**
   * `agent/created` 监听：agent 创建即装分块摘要兜底（1.41.0）。
   *
   * @param {any} payload - 事件载荷（`{ agent }`）。
   * @returns {void}
   */
  function onAgentCreated(payload) {
    try {
      const agent = payload?.agent;
      if (agent === undefined || agent === null) return;
      guardForAgent(agent);
      ensureSummarizer(agent);
    } catch (error) {
      log('debug', `[dsh-session-enhance/compact] agent/created summarizer install failed: ${messageOf(error)}`);
    }
  }

  return {
    attach,
    onPreStep,
    onTurnStopping,
    onSessionEvent,
    onRequestError,
    onStatus,
    runAutoTier,
    decide,
    pruneAll,
    pruneIfNeeded,
    describe,
    diag,
    statusFor,
    effectiveWindowFor,
    resetAutoFailures,
    compactionFor,
    prunerFor,
    commandsFor,
    ensureSummarizer,
    /**
     * 1.41.4：记一条「面板手动压缩」生命周期（start / done / failed / no-range / timeout）。
     *
     * 由 `lib/context/host.mjs` 调用；以前这条路径在宿主日志里完全不可见。
     *
     * @param {{ sessionId?: string, outcome?: string, elapsedMs?: number, timeoutMs?: number } & Record<string, unknown>} [payload] - 现场信息。
     * @returns {void}
     */
    noteManual: (payload = {}) => {
      const { sessionId, outcome, elapsedMs, timeoutMs, ...extra } = payload;
      // 1.41.6：保留字段（t / kind）不允许被调用方的 ...extra 覆盖。
      delete extra.t;
      delete extra.kind;
      journal.write(`manual-${outcome ?? 'event'}`, {
        sessionId: sessionId ?? null,
        elapsedMs: typeof elapsedMs === 'number' ? elapsedMs : null,
        timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : null,
        ...extra,
      });
    },
    /** 给一个具体引擎实例装分块摘要补丁（供 apply 层的 ctx.inject 使用）。 */
    patchEngine: (engine) => installChunkedSummarizer(engine),
    lastCompactionError,
    /** 1.43.2：只读检测会话级压缩锁（供压缩失败诊断；修复见 scripts/repair-compaction-lock.mjs）。 */
    inspectCompactionLock: inspectLock,
  };
}

/**
 * 1.41.0：Host 平面的 compaction 引擎一就绪就装上分块摘要补丁。
 *
 * 必须在 **apply 层**调用（与 `installContextChannel` 同一层），不能放进 `attach()`：
 * `attach()` 跑在 `ctx.effect(factory)` 里，在 effect 内部再 `ctx.inject` 不是可靠的用法。
 *
 * 为什么需要：用户在新进程里**直接输入 `/compact`** 时命令不经过 agent loop，也不会触发
 * `agent/pre-step`；如果引擎实例此刻还没被补丁过，大会话会走官方单次摘要（超窗即失败）。
 * `agent/created` 覆盖的是 agent 可见的引擎；这里补上 Host 平面那一份（profile 里
 * `include:compaction-basic` 是全局行）。
 *
 * @param {any} ctx - 插件上下文。
 * @param {any} driver - `createCompactionDriver` 的返回值。
 * @param {any} [logger] - 日志。
 * @returns {void}
 */
export function installEagerSummarizer(ctx, driver, logger) {
  const log = (level, message) => {
    try {
      logger?.[level]?.(message);
    } catch {
      // 日志失败不影响主流程。
    }
  };
  if (typeof ctx?.inject !== 'function') {
    try {
      driver?.patchEngine?.(serviceOf(ctx, 'compaction'));
    } catch (error) {
      log('debug', `[dsh-session-enhance/compact] eager summarizer install failed: ${messageOf(error)}`);
    }
    return;
  }
  try {
    ctx.inject(['compaction'], (scoped) => {
      scoped.effect(() => {
        try {
          driver?.patchEngine?.(scoped.compaction);
        } catch (error) {
          log('debug', `[dsh-session-enhance/compact] eager summarizer install failed: ${messageOf(error)}`);
        }
        return () => {};
      }, 'dsh-session-enhance: eager chunked summarizer');
    });
  } catch (error) {
    log('debug', `[dsh-session-enhance/compact] eager inject failed: ${messageOf(error)}`);
  }
}
