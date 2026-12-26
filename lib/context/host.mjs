/**
 * 「上下文用量 + 手动压缩」组件的 Host 半。
 *
 * ## 它解决什么
 *
 * 会话越长，模型请求的输入 token 越接近上下文窗口；一旦超过窗口，提供方直接返回
 * `CONTEXT_WINDOW_EXCEEDED`，这一轮只能失败（用户看到的是一整轮红色错误，
 * 且"继续/重试"只会让输入更长）。本组件给浏览器半提供两件事：
 *
 * 1. `get`：当前会话的估算上下文用量与窗口大小（来自 `ctx.tokenMeter.contextPressure`）；
 * 2. `compact`：立即对当前会话做一次**手动压缩**（来自 `ctx.compaction.compactNow`）。
 *
 * ## 依赖是软依赖
 *
 * - `tokenMeter`：随附组合通常都在；缺失时 `get` 返回 `available:false`，按钮隐藏。
 * - `compaction`：只有挂载了 `@deepseek-ai/dsh-compaction-basic` 时才有这个服务。
 *   缺失时 `compact` 返回 `COMPACTION_UNAVAILABLE`（界面把按钮置灰并提示），
 *   绝不静默失败。
 *
 * ## 与官方 `/compact` 命令的关系
 *
 * 手动压缩**首选执行官方 `/compact` 命令**（`ctx.commands.execute(agent, '/compact', [], signal)`，
 * 见下方 `hasCommand` 分支）：与用户在输入框里打字走同一条链路，会写入 `command/run`
 * 与 `command/done`（带 `sourceCommandId`），聊天记录里出现官方命令反馈与压缩摘要卡片。
 * 只有命令未注册（未启用 `dsh-command-compact`）时才回退到直接调用
 * `ctx.compaction.compactNow()`。
 *
 * @module dsh-session-enhance/lib/context/host
 */

/** 浏览器半调用本组件的 RPC 通道前缀（与分享 / 重试通道各自独立）。 */
export const CONTEXT_RPC_CHANNEL = '/dsh-session-enhance-context';

/** 手动压缩的等待上限：压缩要调用摘要模型，长历史可能跑几分钟。
 *
 * 1.41.4：从 5 分钟提到 **30 分钟**。现场（session-a112bb06，3.3M tokens）分块摘要
 * 需要十几分钟，300 秒上限让每次压缩都在同一秒数被掐断、永远做不完。仍可用配置
 * `manualCompactTimeoutMs` 覆盖（60s–2h）。
 */
export const MANUAL_COMPACT_TIMEOUT_MS = 1_800_000;

/** 手动压缩超时的下限（1 分钟）：再短就必然把正常压缩掐断。 */
export const MIN_MANUAL_COMPACT_TIMEOUT_MS = 60_000;

/** 手动压缩超时的上限（2 小时）。 */
export const MAX_MANUAL_COMPACT_TIMEOUT_MS = 7_200_000;

/** 请求体上限：只传 sessionId，32 KiB 富余。 */
export const MAX_RPC_BODY_BYTES = 32 * 1024;

/**
 * 组装 `{ ok, value }` 成功信封。
 *
 * @param {unknown} value - 返回值。
 * @returns {{ ok: true, value: unknown }} 信封。
 */
function ok(value) {
  return { ok: true, value };
}

/**
 * 组装 `{ ok:false, error }` 失败信封（`details` 必须是对象）。
 *
 * @param {string} code - 机器可读错误码。
 * @param {string} message - 人类可读说明。
 * @param {Record<string, unknown>} [details] - 附加诊断字段（可选；必须是对象）。
 * @returns {{ ok: false, error: { code: string, message: string, details: object } }} 信封。
 */
function fail(code, message, details = {}) {
  return { ok: false, error: { code, message, details } };
}

/**
 * 从 payload 里读 sessionId（空/null/非字符串一律无效）。
 *
 * @param {unknown} payload - RPC payload。
 * @returns {string | undefined} 会话 id。
 */
function readSessionId(payload) {
  if (payload === null || typeof payload !== 'object') return undefined;
  const value = /** @type {{ sessionId?: unknown }} */ (payload).sessionId;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * 软取一个 Host 服务。
 *
 * @param {any} ctx - 插件上下文。
 * @param {string} name - 服务名。
 * @returns {any} 服务或 undefined。
 */
function serviceOf(ctx, name) {
  return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name];
}

/**
 * 安全读取分级压缩驱动器的描述（缺失/异常时返回空对象）。
 *
 * @param {any} driver - 驱动器。
 * @returns {{ autoCompact?: boolean, pruneRatio?: number, compactRatio?: number, maxOverflowRetries?: number }} 描述。
 */
function safeDescribe(driver) {
  try {
    const described = driver?.describe?.();
    return described !== null && typeof described === 'object' ? described : {};
  } catch {
    return {};
  }
}

/**
 * 从官方 `/compact` 的成功文案里解析压缩条数与释放 token 数。
 *
 * `dsh-command-compact` 的固定文案是
 * `Compacted N history items (~M tokens).`；解析失败时两个字段都为 null（界面只显示
 * 通用成功提示，不影响正确性）。
 *
 * @param {string} text - 命令返回的成功文案。
 * @returns {{ items: number | null, tokensSaved: number | null }} 解析结果。
 */
function parseCompactText(text) {
  const match = /Compacted\s+(\d+)\s+history items? \(~([\d,]+)\s+tokens?\)/iu.exec(text);
  if (match === null) return { items: null, tokensSaved: null };
  const items = Number.parseInt(match[1], 10);
  const tokens = Number.parseInt(String(match[2]).replaceAll(',', ''), 10);
  return {
    items: Number.isSafeInteger(items) ? items : null,
    tokensSaved: Number.isSafeInteger(tokens) ? tokens : null,
  };
}

/**
 * 把官方 `/compact` 命令返回的失败文案映射成稳定机器码。
 *
 * 命令把 `ManualCompactionError` 的每个 code 转成了一句人话；这里按关键短语反推，
 * 让浏览器半仍能用与直接调用服务时相同的错误码做展示（也便于将来文案微调时兜底）。
 *
 * @param {string} text - 命令返回的失败文案。
 * @returns {string} 机器码。
 */
function compactionTextCode(text) {
  if (/cancel/i.test(text)) return 'CANCELLED';
  if (/changed before it could be replaced|history selected for compaction changed/i.test(text)) return 'CHANGED';
  if (/could not produce a useful summary/i.test(text)) return 'SUMMARY_FAILED';
  if (/did not finish cleanly/i.test(text)) return 'COMMIT_FAILED';
  if (/could not be saved/i.test(text)) return 'PERSISTENCE_FAILED';
  if (/not idle|active compaction|unavailable/i.test(text)) return 'BUSY';
  return 'COMPACT_FAILED';
}

/**
 * 把 `ManualCompactionError.code` 映射成稳定的机器码。
 *
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 机器码。
 */
function compactionErrorCode(error) {
  const code = error !== null && typeof error === 'object' ? String(/** @type {any} */ (error).code ?? '') : '';
  switch (code) {
    case 'busy':
      return 'BUSY';
    case 'cancelled':
      return 'CANCELLED';
    case 'changed':
      return 'CHANGED';
    case 'summary':
      return 'SUMMARY_FAILED';
    case 'commit':
      return 'COMMIT_FAILED';
    case 'persistence':
      return 'PERSISTENCE_FAILED';
    default:
      return 'COMPACT_FAILED';
  }
}

/**
 * 创建上下文 RPC 端点处理函数（与 HTTP 解耦，可离线单测）。
 *
 * @param {{
 *   ctx: any,
 *   logger?: any,
 *   driver?: any,
 *   readTimeoutMs?: () => unknown,
 *   readLlmTimeouts?: () => Record<string, unknown>,
 * }} options - 依赖。
 * @returns {(method: string, payload: unknown) => Promise<object>} 处理函数。
 */
export function createContextHandler({
  ctx,
  logger,
  driver,
  readTimeoutMs,
  readLlmTimeouts,
  readMemoryHygiene,
  readCuaAutoApprove,
}) {
  /**
   * 读当前手动压缩超时（volatile 配置热更新；异常/非法值回退默认）。
   *
   * @returns {number} 毫秒。
   */
  const timeoutMs = () => {
    let value;
    try {
      value = typeof readTimeoutMs === 'function' ? readTimeoutMs() : undefined;
    } catch {
      value = undefined;
    }
    // 1.41.6：只接受有限数字。`Number(null) / Number('') / Number(false)` 都是 0，
    // 若按 `Number()` 后判有限，会被钳成下限 60s 而不是回落默认值（审查 S4）。
    if (typeof value !== 'number' || !Number.isFinite(value)) return MANUAL_COMPACT_TIMEOUT_MS;
    return Math.min(MAX_MANUAL_COMPACT_TIMEOUT_MS, Math.max(MIN_MANUAL_COMPACT_TIMEOUT_MS, Math.trunc(value)));
  };

  /**
   * 取某会话的 live Agent（compress 与 pressure 都要求会话里有 live agent）。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {any} agent 或 undefined。
   */
  const agentOf = (sessionId) => {
    const agents = serviceOf(ctx, 'agents');
    return typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
  };

  return async function handle(method, payload) {
    switch (method) {
      case 'get': {
        const sessionId = readSessionId(payload);
        if (sessionId === undefined) return fail('BAD_REQUEST', 'payload.sessionId is required');
        const agent = agentOf(sessionId);
        if (agent === undefined || agent === null) {
          // 没有 live agent（历史会话刚打开、或会话已卸载）：没有压力可报，界面隐藏。
          return ok({ available: false, reason: 'NO_LIVE_AGENT' });
        }
        const meter = serviceOf(ctx, 'tokenMeter');
        if (typeof meter?.contextPressure !== 'function') {
          return ok({ available: false, reason: 'NO_TOKEN_METER' });
        }
        let pressure;
        try {
          pressure = meter.contextPressure(agent.session) ?? {};
        } catch (error) {
          logger?.debug?.(`[dsh-session-enhance/context] contextPressure failed: ${String(error?.message ?? error)}`);
          return ok({ available: false, reason: 'PRESSURE_UNAVAILABLE' });
        }
        const compaction =
          (typeof driver?.compactionFor === 'function' ? driver.compactionFor(agent) : undefined) ??
          serviceOf(ctx, 'compaction');
        const commands =
          (typeof driver?.commandsFor === 'function' ? driver.commandsFor(agent) : undefined) ??
          serviceOf(ctx, 'commands');
        const pruner =
          (typeof driver?.prunerFor === 'function' ? driver.prunerFor(agent) : undefined) ??
          serviceOf(ctx, 'toolResultPruner');
        const described = safeDescribe(driver);
        const status = typeof driver?.statusFor === 'function' ? driver.statusFor(agent) : {};
        return ok({
          available: true,
          pressureTokens: typeof pressure.pressureTokens === 'number' ? pressure.pressureTokens : null,
          contextWindow: typeof pressure.contextWindow === 'number' ? pressure.contextWindow : null,
          // 能压 = 有 compaction 服务（直接调用）或能执行官方 /compact 命令（优先路径）。
          canCompact:
            typeof compaction?.compactNow === 'function' || typeof commands?.execute === 'function',
          // 分级压缩：自动开关、两级阈值与预警阈值（浏览器半在「上下文已用」面板里展示）。
          autoCompact: described.autoCompact === true,
          pruneRatio: typeof described.pruneRatio === 'number' ? described.pruneRatio : null,
          compactRatio: typeof described.compactRatio === 'number' ? described.compactRatio : null,
          warningRatio: typeof described.warningRatio === 'number' ? described.warningRatio : null,
          canPrune: typeof pruner?.pruneSession === 'function',
          // 有效窗口与熔断状态：用于「即将用尽」预警与「自动压缩已暂停」提示。
          effectiveWindow: typeof status.effectiveWindow === 'number' ? status.effectiveWindow : null,
          // 最近一次分级决策：回答「为什么这一轮没压」（AUTO_OFF / NO_MEASUREMENT /
          // BELOW_PRUNE_RATIO / BREAKER_OPEN …）。null 表示本轮还没走到决策。
          lastDecision:
            status.lastDecision !== null && typeof status.lastDecision === 'object' ? status.lastDecision : null,
          lastPruned: typeof status.lastPruned === 'number' ? status.lastPruned : 0,
          headroomTokens: typeof described.headroomTokens === 'number' ? described.headroomTokens : null,
          autoFailures: typeof status.autoFailures === 'number' ? status.autoFailures : 0,
          breakerOpen: status.breakerOpen === true,
          // 1.41.0：两个压缩时机门闩——回答「为什么还推迟不压 / 为什么现在压了」。
          providerOverflow: status.providerOverflow === true,
          deferredPending: status.deferredPending === true,
          // 1.42.0：确定性失败后的冷却——回答「为什么现在是 COOLDOWN 而不是又压一次」。
          cooldownUntil: typeof status.cooldownUntil === 'number' ? status.cooldownUntil : null,
          cooldownRemainingMs: typeof status.cooldownRemainingMs === 'number' ? status.cooldownRemainingMs : 0,
          lastFailureKind: typeof status.lastFailureKind === 'string' ? status.lastFailureKind : null,
        });
      }
      case 'compact': {
        const sessionId = readSessionId(payload);
        if (sessionId === undefined) return fail('BAD_REQUEST', 'payload.sessionId is required');
        const agent = agentOf(sessionId);
        if (agent === undefined || agent === null) {
          return fail('NO_LIVE_AGENT', 'This session has no live agent to compact.');
        }
        // 分块摘要兜底：手动压缩（/compact → compactNow）同样可能撞上「压缩请求自身超窗」，
        // 所以进入压缩前确保该 agent 可见的引擎实例已经装上补丁（幂等）。
        if (typeof driver?.ensureSummarizer === 'function') {
          try {
            driver.ensureSummarizer(agent);
          } catch {
            // 安装失败不阻塞原有链路：旧行为（可能报 summary 失败）仍然可用。
          }
        }
        // 优先用该 agent 自己 preset 隔离组里的实例（标准模式下压缩服务由 preset 提供），
        // 取不到再回退 Host 平面。
        const compaction =
          (typeof driver?.compactionFor === 'function' ? driver.compactionFor(agent) : undefined) ??
          serviceOf(ctx, 'compaction');
        const commands =
          (typeof driver?.commandsFor === 'function' ? driver.commandsFor(agent) : undefined) ??
          serviceOf(ctx, 'commands');
        const hasCommand = typeof commands?.execute === 'function';
        if (typeof compaction?.compactNow !== 'function' && !hasCommand) {
          return fail(
            'COMPACTION_UNAVAILABLE',
            'Compaction is not available in this deployment (mount @deepseek-ai/dsh-compaction-basic).',
          );
        }
        const controller = new AbortController();
        const limitMs = timeoutMs();
        const startedAt = Date.now();
        // 1.41.4：面板手动压缩的起止都写进压缩日志——以前这条路径在宿主日志里完全不可见，
        // 用户只能看到 `manual compaction timed out`，连"跑了几次、每次多久"都查不到。
        // 1.41.6：计时起点前移到**修剪之前**——用户实际等待 = 修剪 + 压缩，分开记两段耗时。
        const noteManual = (outcome, extra = {}) => {
          try {
            driver?.noteManual?.({
              sessionId,
              outcome,
              elapsedMs: Date.now() - startedAt,
              timeoutMs: limitMs,
              pruneMs,
              ...extra,
            });
          } catch {
            // 记录失败不影响压缩。
          }
        };
        /** 修剪耗时（`let` 是为了让 `noteManual('start')` 也能安全读到 0）。 */
        let pruneMs = 0;
        noteManual('start');
        const timer = setTimeout(() => {
          // 超时不只 abort，还要在驱动器的压缩日志里留一条 —— 这条路径以前完全静默。
          noteManual('timeout');
          controller.abort(new Error(`manual compaction timed out after ${Math.round(limitMs / 1000)}s`));
        }, limitMs);
        timer.unref?.();
        // 分级手动压缩的第一步：**只有压力达到 L1 阈值**才批量修剪超预算工具结果。
        // 5.3.0 之前这里无条件先剪：对「没有可压缩历史」的会话点压缩，会先永久剪掉
        // 工具结果中间段、再返回 NO_RANGE —— 压缩没发生，损失发生了。
        const pruneStartedAt = Date.now();
        const prune =
          typeof driver?.pruneIfNeeded === 'function'
            ? driver.pruneIfNeeded(agent)
            : { available: false, pruned: 0, charsRemoved: 0, skipped: true };
        pruneMs = Date.now() - pruneStartedAt;
        const pruned = typeof prune?.pruned === 'number' ? prune.pruned : 0;
        const charsRemoved = typeof prune?.charsRemoved === 'number' ? prune.charsRemoved : 0;
        const pruneSkipped = prune?.skipped === true;
        const pruneReason = typeof prune?.reason === 'string' ? prune.reason : '';
        try {
          const signal =
            typeof AbortSignal.any === 'function'
              ? AbortSignal.any([controller.signal])
              : controller.signal;

          // 首选「执行官方 /compact 命令」：与用户在输入框里打 /compact 走完全同一条
          // 链路（command/run → compactNow → command/done，带 sourceCommandId）。
          // 这样聊天记录里会出现官方命令反馈与压缩摘要节点（CC 的 /compact 也是这样），
          // 而不是只在我们的小行里提示一句。
          if (hasCommand) {
            const settled = await commands.execute(agent, '/compact', [], signal);
            if (settled !== undefined) {
              const result = settled.result ?? {};
              if (result.kind === 'success') {
                const text = typeof result.text === 'string' ? result.text : '';
                // dsh-command-compact 在「没有可压缩历史」时也返回 success，文本固定。
                if (/no compactable history/i.test(text)) {
                  noteManual('no-range', { via: 'command' });
                  return ok({
                    compacted: false,
                    reason: 'NO_RANGE',
                    via: 'command',
                    text,
                    pruned,
                    charsRemoved,
                    pruneSkipped,
                    pruneReason,
                  });
                }
                const parsed = parseCompactText(text);
                noteManual('done', { via: 'command', items: parsed.items ?? null });
                if (typeof driver?.resetAutoFailures === 'function') driver.resetAutoFailures(agent);
                return ok({
                  compacted: true,
                  via: 'command',
                  text,
                  items: parsed.items,
                  tokensSaved: parsed.tokensSaved,
                  pruned,
                  charsRemoved,
                  pruneSkipped,
                  pruneReason,
                });
              }
              // 命令把 ManualCompactionError 转成了人话 text；按文案映射稳定机器码。
              const text = typeof result.text === 'string' ? result.text : '';
              const code = compactionTextCode(text);
              // 1.43.2：官方 `busy` 有两种完全不同的原因——
              // ① 这个会话自己的日志里有未收尾的 `compaction/start`（上次压缩被打断，
              //    重启也清不掉，必须补 end）；② agent 有开着的一轮/唤醒队列（稍等即可）。
              // 官方文案把两者混成一句，这里查一次日志把 ① 单独识别出来并给出修复入口。
              if (code === 'BUSY' && typeof driver?.inspectCompactionLock === 'function') {
                let lock;
                try {
                  lock = await driver.inspectCompactionLock(sessionId);
                } catch {
                  lock = undefined;
                }
                if (lock?.locked === true) {
                  noteManual('failed', {
                    via: 'command',
                    code: 'STALE_COMPACTION_LOCK',
                    staleStartSeq: lock.startSeq ?? null,
                  });
                  logger?.warn?.(
                    `[dsh-session-enhance/context] compaction blocked by a stale compaction/start at seq ${lock.startSeq}; `
                      + 'run scripts/repair-compaction-lock.mjs (dry-run by default) to repair the log',
                  );
                  return fail('STALE_COMPACTION_LOCK', lock.message, {
                    via: 'command',
                    staleStartSeq: lock.startSeq ?? null,
                    repairScript: 'scripts/repair-compaction-lock.mjs',
                  });
                }
              }
              noteManual('failed', { via: 'command', code });
              logger?.debug?.(`[dsh-session-enhance/context] /compact failed (${code}): ${text}`);
              return fail(code, text === '' ? 'manual compaction failed' : text, {
                via: 'command',
                pruned,
                charsRemoved,
                pruneSkipped,
                pruneReason,
              });
            }
            // 命令名没注册上（没有 command-compact）：落到下面的直接服务调用。
          }

          const result = await compaction.compactNow(agent, signal, 'dsh-session-enhance-context');
          if (result === null || result === undefined) {
            noteManual('no-range', { via: 'service' });
            return ok({
              compacted: false,
              reason: 'NO_RANGE',
              via: 'service',
              pruned,
              charsRemoved,
              pruneSkipped,
              pruneReason,
            });
          }
          if (typeof driver?.resetAutoFailures === 'function') driver.resetAutoFailures(agent);
          noteManual('done', { via: 'service' });
          return ok({
            compacted: true,
            via: 'service',
            items: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : null,
            tokensSaved:
              typeof result.shadowedTokenCount === 'number' ? result.shadowedTokenCount : null,
            pruned,
            charsRemoved,
            pruneSkipped,
            pruneReason,
          });
        } catch (error) {
          const code = compactionErrorCode(error);
          const message = String(error?.message ?? error);
          // 1.41.6：超时已经单独记过 `manual-timeout`，这里再记 `manual-failed` 会重复计数；
          // 用 reason 标出来，统计侧可按 reason 去重（审查 Q2）。
          noteManual('failed', {
            via: hasCommand ? 'command' : 'service',
            code,
            ...(controller.signal.aborted ? { reason: 'timeout' } : {}),
          });
          logger?.debug?.(`[dsh-session-enhance/context] manual compaction failed (${code}): ${message}`);
          return fail(code, message, {
            via: hasCommand ? 'command' : 'service',
            pruned,
            charsRemoved,
            pruneSkipped,
            pruneReason,
          });
        } finally {
          clearTimeout(timer);
        }
      }
      case 'lastError': {
        // 1.35.0：把「最近一次压缩失败的原始原因」暴露给浏览器半。
        // 官方只回一句 "could not produce a useful summary"，而底层差别很大
        // （429/503、上下文超窗、用户 abort、摘要真没产出），建议完全不同。
        const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
        if (sessionId === '') return fail('INVALID_INPUT', 'sessionId is required');
        const agent = agentOf(ctx, sessionId);
        const value = typeof driver?.lastCompactionError === 'function'
          ? await driver.lastCompactionError(agent === undefined ? { session: { id: sessionId } } : agent)
          : undefined;
        return ok({ diagnosis: value ?? null });
      }
      case 'diag': {
        const compaction = serviceOf(ctx, 'compaction');
        const meter = serviceOf(ctx, 'tokenMeter');
        const commands = serviceOf(ctx, 'commands');
        const pruner = serviceOf(ctx, 'toolResultPruner');
        const driverDiag = typeof driver?.diag === 'function' ? driver.diag() : {};
        // 1.44.1：模型请求超时的模式 / 生效值 / 计数。读取失败不能拖垮诊断本身。
        let llmTimeouts;
        try {
          llmTimeouts = typeof readLlmTimeouts === 'function' ? readLlmTimeouts() : undefined;
        } catch {
          llmTimeouts = undefined;
        }
        // 内存卸载组件挂载时透出宿主内存卫生快照（缓存裁剪计数 / 堆水位 / 最近一次错误）；
        // 组件停用时读取器返回 undefined。读取失败不拖垮诊断本身。
        let memoryHygiene;
        try {
          memoryHygiene = typeof readMemoryHygiene === 'function' ? readMemoryHygiene() : undefined;
        } catch {
          memoryHygiene = undefined;
        }
        // 电脑操作免确认组件挂载时透出自动放行计数与最近一次决定；组件停用时省略。
        let cuaAutoApprove;
        try {
          cuaAutoApprove = typeof readCuaAutoApprove === 'function' ? readCuaAutoApprove() : undefined;
        } catch {
          cuaAutoApprove = undefined;
        }
        return ok({
          hasCompaction: typeof compaction?.compactNow === 'function',
          hasTokenMeter: typeof meter?.contextPressure === 'function',
          hasCommand: typeof commands?.execute === 'function',
          hasPruner: typeof pruner?.pruneSession === 'function',
          timeoutMs: timeoutMs(),
          ...(llmTimeouts === undefined ? {} : { llmTimeouts }),
          ...(memoryHygiene === undefined ? {} : { memoryHygiene }),
          ...(cuaAutoApprove === undefined ? {} : { cuaAutoApprove }),
          ...driverDiag,
        });
      }
      default:
        return fail('UNKNOWN_METHOD', `Unknown endpoint "${String(method)}"`);
    }
  };
}

/**
 * 在 Host 的 web server 上注册上下文 RPC 前缀路由。
 *
 * 与分享 / 重试通道相同的配方：自建 prefix 路由（认证由 webServer 前置完成，
 * `WebRoute.auth` 默认 `required`）；`webServer` 形状不兼容时退回官方
 * `connection.rpc.handle`。
 *
 * @param {any} ctx - 插件上下文。
 * @param {(method: string, payload: unknown) => Promise<object>} handler - 端点处理函数。
 * @returns {void}
 */
export function installContextChannel(ctx, handler) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['connection', 'webServer'], (rpcCtx) => {
    rpcCtx.effect(() => {
      const connection = rpcCtx.connection;
      const webServer = rpcCtx.webServer;
      if (connection === undefined || webServer === undefined) return () => {};

      /** 读请求体（Node 的 req 是 AsyncIterable<Buffer>）。 */
      const readBody = async (req) => {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.length;
          if (total > MAX_RPC_BODY_BYTES) return undefined;
          chunks.push(buffer);
        }
        return Buffer.concat(chunks);
      };

      try {
        return webServer.register({
          kind: 'prefix',
          path: CONTEXT_RPC_CHANNEL,
          handler: async (req, res) => {
            // DSH 0.3.0-rc.1：鉴权改到 webServer 前置认证（`WebRoute.auth` 默认
            // `required`），未准入的请求在到达本 handler 之前就被拒（401/403/503），
            // 这里不再调 `connection.admit(req)`（rc.1 起它要求 inject
            // `connection.authentication`，调用会抛 "cannot get property"）。
            if (req.method !== 'POST') {
              res.writeHead(404);
              res.end('not found');
              return;
            }
            let body;
            try {
              body = await readBody(req);
            } catch {
              res.writeHead(400);
              res.end('body unreadable');
              return;
            }
            if (body === undefined) {
              res.writeHead(413);
              res.end('body too large');
              return;
            }
            let request;
            try {
              request = JSON.parse(body.toString('utf8'));
            } catch {
              res.writeHead(400);
              res.end('body is not JSON');
              return;
            }
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const endpoint = url.pathname.startsWith(`${CONTEXT_RPC_CHANNEL}/`)
              ? url.pathname.slice(CONTEXT_RPC_CHANNEL.length + 1)
              : '';
            let result;
            try {
              result = await handler(String(request?.method ?? endpoint), request?.payload);
            } catch (error) {
              result = fail('INTERNAL', String(error?.message ?? error));
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'server-response', rpcId: request?.rpcId, result }));
          },
        });
      } catch {
        try {
          return connection.rpc.handle(CONTEXT_RPC_CHANNEL, async (method, payload) =>
            handler(method, payload),
          );
        } catch {
          return () => {};
        }
      }
    }, 'dsh-session-enhance: context rpc channel');
  });
}
