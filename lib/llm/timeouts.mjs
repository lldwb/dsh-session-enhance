/**
 * 模型请求的两道流式超时：「流式首字节」+「流式静默」。
 *
 * ## 为什么需要
 *
 * DSH 的 pi-ai 适配器自带一个 `streamIdleTimeoutMs`（provider 维度，默认 5 分钟），
 * 但它是**按 provider 配置**的，插件改不了；而且只有「静默」一种形态：首 token 之前
 * 的长等待与流中间卡住只能等同一个 5 分钟。现场（session-3d5ff59d）：sub2api 路由
 * 连续 6 次 `pi-ai stream idle timeout after 300000ms`，每次空等 5 分钟、重试后照旧，
 * 累计约 30 分钟。
 *
 * 所以本插件在**适配器边界**加两道更短、可配置的闸：
 *
 * - 首字节：请求开始到第一个 chunk 的最长等待；
 * - 静默：chunk 之间的最大间隔（0 = 关闭，不装定时器）。
 *
 * 两道闸都只**中止本次请求**并交回一个 `TIMEOUT` 失败，不自己重试：重试仍由官方
 * `llm-retry` / agent 层恢复按路由的 `retryPolicy` 统一决定（本插件不抢这层语义）。
 *
 * ## 为什么 patch `llm.adapterStream` 而不是监听 `llm/stream` 事件
 *
 * `llm/stream` 是官方 waterfall，但它的 `next()` **不接受参数**（Cordis 只把原始
 * args 传给监听器），监听器无法把自己的 `AbortSignal` 交给适配器 —— 超时后只能停止
 * 消费，底层 HTTP 要等适配器自己的 watchdog（默认 5 分钟）才断，重试会不断堆积在途
 * 请求。
 *
 * `adapterStream` 是 waterfall 之后、适配器之前的**唯一收口**（`stream()` 与
 * `preparedCall.stream()` 都走它），在这里换掉 `options.signal` 再调用原方法：
 *
 * - 事件监听器仍看到原始 options ——`dsh-session-title` 依赖
 *   `isAgentLoopRequest(options)` 判断主请求，在事件层复制 options 会让标题生成失效；
 *   在这一层复制则不影响；
 * - 超时触发时 abort 我们自己的 controller，适配器（pi-ai / deepseek）内部的
 *   `AbortSignal.any` 会真正取消 HTTP 请求。
 *
 * 私有方法缺失（未来版本改名）时降级为 `llm/stream` 监听：仍能快速失败，但不提前
 * 取消底层请求。两条路径都会在启动日志里写明 `mode`，便于判断当前跑的是哪条。
 *
 * @module dsh-session-enhance/lib/llm/timeouts
 */

/** 首字节超时的默认值（毫秒）：等待首个 chunk 的最长时间（120 秒）。 */
export const FIRST_BYTE_TIMEOUT_MS = 120_000;

/** 静默超时的默认值（毫秒）：两个 chunk 之间的最大间隔（180 秒）。 */
export const IDLE_TIMEOUT_MS = 180_000;

/** 两道闸共同的取值范围（毫秒）：0～600 秒，`0` 表示关闭该道闸。 */
export const TIMEOUT_MIN_MS = 0;

/** 两道闸允许的最大值（毫秒）：600 秒。 */
export const TIMEOUT_MAX_MS = 600_000;

/** 首字节超时允许的最小值（毫秒）：0（关闭）。 */
export const FIRST_BYTE_MIN_MS = TIMEOUT_MIN_MS;

/** 首字节超时允许的最大值（毫秒）：600 秒。 */
export const FIRST_BYTE_MAX_MS = TIMEOUT_MAX_MS;

/** 静默超时允许的最小值（毫秒）：0（关闭）。 */
export const IDLE_MIN_MS = TIMEOUT_MIN_MS;

/** 静默超时允许的最大值（毫秒）：600 秒。 */
export const IDLE_MAX_MS = TIMEOUT_MAX_MS;

/** 与 `@deepseek-ai/dsh-llm` 的规范错误码同值（`TIMEOUT` 是可重试的暂时性失败）。 */
export const TIMEOUT_CODE = 'TIMEOUT';

/**
 * 归一一个「可能来自配置 / 旧值 / 字符串」的数值。
 *
 * @param {unknown} value - 原始值。
 * @returns {number | undefined} 有限数值，否则 `undefined`。
 */
function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * 把配置里的首字节超时收敛到合法区间。
 *
 * `0` 是合法值（关闭该道闸），其它值收敛到 `[0, 600s]`。
 *
 * @param {unknown} value - 配置值（毫秒）。
 * @returns {number} 合法毫秒数（`0` 表示关闭；默认 {@link FIRST_BYTE_TIMEOUT_MS}）。
 */
export function normalizeFirstByteTimeoutMs(value) {
  const parsed = finiteNumber(value);
  if (parsed === undefined) return FIRST_BYTE_TIMEOUT_MS;
  return Math.min(TIMEOUT_MAX_MS, Math.max(TIMEOUT_MIN_MS, Math.round(parsed)));
}

/**
 * 把配置里的静默超时收敛到合法区间。
 *
 * `0` 是合法值（关闭），其它值收敛到 `[0, 600s]`。
 *
 * @param {unknown} value - 配置值（毫秒）。
 * @returns {number} 合法毫秒数（`0` 表示关闭；默认 {@link IDLE_TIMEOUT_MS}）。
 */
export function normalizeIdleTimeoutMs(value) {
  const parsed = finiteNumber(value);
  if (parsed === undefined) return IDLE_TIMEOUT_MS;
  return Math.min(TIMEOUT_MAX_MS, Math.max(TIMEOUT_MIN_MS, Math.round(parsed)));
}

/**
 * 当前挂载中的「超时配置」组件提供的诊断读取器。
 *
 * 诊断归超时组件所有；主组件只通过这里读取（停用时返回 undefined，不伪造空快照）。
 */
let activeLlmTimeoutDiagnostics = null;

/**
 * 注册超时组件诊断读取器，返回释放函数（组件卸载时清除）。
 *
 * @param {(() => object) | null} reader - 诊断读取函数。
 * @returns {() => void} 释放函数。
 */
export function registerLlmTimeoutDiagnostics(reader) {
  activeLlmTimeoutDiagnostics = typeof reader === 'function' ? reader : null;
  return () => {
    if (activeLlmTimeoutDiagnostics === reader) activeLlmTimeoutDiagnostics = null;
  };
}

/**
 * 读取当前挂载的超时组件诊断快照；未挂载或读取失败时返回 undefined。
 *
 * @returns {object | undefined} 诊断快照。
 */
export function readActiveLlmTimeoutDiagnostics() {
  if (typeof activeLlmTimeoutDiagnostics !== 'function') return undefined;
  try {
    return activeLlmTimeoutDiagnostics();
  } catch {
    return undefined;
  }
}

/**
 * 旧主行 `streamFirstByteTimeoutMs` / `streamIdleTimeoutMs` 的兼容读取器。
 *
 * 拆成独立组件后，旧 profile 仍把这两个键写在主行；主行保留废弃字段并在
 * `apply` 时注册读取器，超时组件在自身行未显式写对应字段时用它做回退。
 */
let legacyTimeoutConfigReader = null;

/**
 * 注册旧超时配置读取器（由主组件注册），返回释放函数。
 *
 * @param {(() => { firstByteMs?: unknown, idleMs?: unknown }) | null} reader - 读取旧主行字段。
 * @returns {() => void} 释放函数。
 */
export function registerLegacyTimeoutConfig(reader) {
  legacyTimeoutConfigReader = typeof reader === 'function' ? reader : null;
  return () => {
    if (legacyTimeoutConfigReader === reader) legacyTimeoutConfigReader = null;
  };
}

/**
 * 读取旧主行里的超时配置（仅返回显式写过的字段）。
 *
 * 没有注册、主行未启用或读取抛错时返回空对象。
 *
 * @returns {{ firstByteMs?: unknown, idleMs?: unknown }} 旧配置值。
 */
export function readLegacyTimeoutConfig() {
  if (typeof legacyTimeoutConfigReader !== 'function') return {};
  try {
    const value = legacyTimeoutConfigReader();
    return value !== null && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/**
 * 读取当前的超时计划（每次请求都读，volatile 配置改了立即生效）。
 *
 * @param {() => unknown} [readFirstByte] - 读 `streamFirstByteTimeoutMs`。
 * @param {() => unknown} [readIdle] - 读 `streamIdleTimeoutMs`。
 * @returns {{ firstByteMs: number, idleMs: number }} 归一后的计划。
 */
export function readTimeoutPlan(readFirstByte, readIdle) {
  let firstByte;
  let idle;
  try {
    firstByte = typeof readFirstByte === 'function' ? readFirstByte() : undefined;
  } catch {
    firstByte = undefined;
  }
  try {
    idle = typeof readIdle === 'function' ? readIdle() : undefined;
  } catch {
    idle = undefined;
  }
  return {
    firstByteMs: normalizeFirstByteTimeoutMs(firstByte),
    idleMs: normalizeIdleTimeoutMs(idle),
  };
}

/**
 * 造一条终局 `finish` chunk：与适配器失败时 `adapterFailureChunk()` 给出的形状一致。
 *
 * 走 **in-band 失败**（而不是抛错）：agent loop 的 `AssistantStreamAttempt` 正是按
 * `finish.reason.kind === 'error'` 进入 `agent/request-finish`，重试策略再按 `TIMEOUT`
 * 决定是否重试。
 *
 * @param {'first-byte' | 'idle'} kind - 触发的是哪道闸。
 * @param {number} timeoutMs - 该闸的毫秒数。
 * @returns {any} `StreamChunk` 形状的终局分片。
 */
export function timeoutFinishChunk(kind, timeoutMs) {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        message: `dsh-session-enhance: stream ${kind} timeout after ${timeoutMs}ms`,
        code: TIMEOUT_CODE,
      },
    },
  };
}

/**
 * 超时诊断计数器（供 `context/diag` RPC 读取）。
 *
 * ## 为什么需要
 *
 * 这道能力是**在私有运行时收口上 patch** 的：`mode` 说明装没装上，但“最近到底有没有
 * 真的超时、几次、哪道闸、哪个路由”只能靠运行时回答。启动 info 日志在 headless /
 * 沙箱里不一定留存（本次实测 sandbox 不落启动日志），所以把计数做进 `diag`——
 * 用户问“为什么又开始等 5 分钟”时，先看 `diag.llmTimeouts` 就能区分：
 * “一次都没触发（闸没生效/上游没停）” vs “触发了但被重试策略抵消”。
 *
 * 只保留**最近一次**的归因信息与两类计数；不做时间序列（那是 session 日志的事）。
 *
 * @returns {{ record: (kind: 'first-byte' | 'idle', detail?: { provider?: string, model?: string, purpose?: string }) => void, snapshot: () => Record<string, unknown> }} 计数器。
 */
export function createTimeoutDiagnostics() {
  const state = {
    firstByteTimeouts: 0,
    idleTimeouts: 0,
    lastTimeoutAt: '',
    lastTimeoutKind: '',
    lastTimeoutProvider: '',
    lastTimeoutModel: '',
    lastTimeoutPurpose: '',
  };
  return {
    record(kind, detail = {}) {
      if (kind === 'first-byte') state.firstByteTimeouts += 1;
      else if (kind === 'idle') state.idleTimeouts += 1;
      else return;
      state.lastTimeoutAt = new Date().toISOString();
      state.lastTimeoutKind = kind;
      state.lastTimeoutProvider = typeof detail.provider === 'string' ? detail.provider : '';
      state.lastTimeoutModel = typeof detail.model === 'string' ? detail.model : '';
      state.lastTimeoutPurpose = typeof detail.purpose === 'string' ? detail.purpose : '';
    },
    snapshot() {
      return { ...state };
    },
  };
}

/**
 * 把一次 `iterator.next()` 与一个定时器赛跑。
 *
 * 超时后这次 demand 会被放弃，但适配器内部可能仍然挂着它；所以这里对 `pending`
 * 挂一个吞异常的 handler，避免它之后 settle 成 `unhandledRejection`。
 *
 * @param {AsyncIterator<any>} iterator - 下游 chunk 迭代器。
 * @param {number} limitMs - 毫秒；`<= 0` 表示不装定时器（无限等）。
 * @returns {Promise<{ kind: 'value', result: IteratorResult<any> } | { kind: 'timeout' } | { kind: 'error', error: unknown }>} 赛跑结果。
 */
function nextWithin(iterator, limitMs) {
  const pending = Promise.resolve().then(() => iterator.next());
  pending.catch(() => {});

  if (!(typeof limitMs === 'number' && limitMs > 0)) {
    return pending.then(
      (result) => ({ kind: 'value', result }),
      (error) => ({ kind: 'error', error }),
    );
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'timeout' });
    }, limitMs);

    pending.then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: 'value', result });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: 'error', error });
      },
    );
  });
}

/**
 * 尽力关闭下游迭代器（不 await：一次被放弃的 demand 可能让 `return()` 排很久）。
 *
 * @param {AsyncIterator<any>} iterator - 下游迭代器。
 * @returns {void}
 */
function closeIterator(iterator) {
  try {
    const close = typeof iterator?.return === 'function' ? iterator.return.bind(iterator) : undefined;
    if (close === undefined) return;
    Promise.resolve(close()).catch(() => {});
  } catch {
    // 已经结束 / 已释放：无需处理。
  }
}

/**
 * 给一条 chunk 流套上两道超时闸。
 *
 * 正常流原样透传；任意一次 `next()` 超过闸门时长时：
 *
 * 1. abort `controller`（有的话）——适配器会因此取消底层 HTTP 请求；
 * 2. `yield` 一条 `TIMEOUT` 终局 `finish`；
 * 3. 关闭下游迭代器并结束。
 *
 * **调用方已 abort 时不报超时**：用户点停止 / 回合被取消时，下游本来就会以 aborted
 * 收场；如果这时恰好撞上闸门到期，再补一条 TIMEOUT 会把「用户中止」误记成「上游
 * 超时」（会话日志与诊断都会被误导）。所以 `callerSignal.aborted === true` 时只做
 * 清理、不产出终局、不计诊断。
 *
 * @param {AsyncIterable<any>} stream - 下游 chunk 流（`llm.stream()` / `adapterStream` 的返回）。
 * @param {{ firstByteMs?: number, idleMs?: number, controller?: AbortController, callerSignal?: AbortSignal, onTimeout?: (kind: 'first-byte' | 'idle', timeoutMs: number) => void }} [options] - 计划、可选中止器与调用方 signal。
 * @returns {AsyncGenerator<any, void, unknown>} 带超时的 chunk 流。
 */
export async function* enforceStreamTimeouts(stream, options = {}) {
  const {
    firstByteMs = FIRST_BYTE_TIMEOUT_MS,
    idleMs = IDLE_TIMEOUT_MS,
    controller,
    callerSignal,
    onTimeout,
  } = options;
  const iterator = stream[Symbol.asyncIterator]();
  let first = true;
  let completed = false;

  try {
    for (;;) {
      const limitMs = first ? firstByteMs : idleMs;
      const outcome = await nextWithin(iterator, limitMs);

      if (outcome.kind === 'error') throw outcome.error;

      if (outcome.kind === 'timeout') {
        const callerAborted = callerSignal?.aborted === true;
        try {
          controller?.abort(new Error(`dsh-session-enhance: stream timeout after ${limitMs}ms`));
        } catch {
          // 已经 abort / 不支持的实现：结果仍按超时收口。
        }
        if (callerAborted) return;
        try {
          onTimeout?.(first ? 'first-byte' : 'idle', limitMs);
        } catch {
          // 观测失败不影响收口。
        }
        yield timeoutFinishChunk(first ? 'first-byte' : 'idle', limitMs);
        return;
      }

      if (outcome.result.done === true) {
        completed = true;
        return;
      }
      yield outcome.result.value;
      first = false;
    }
  } finally {
    if (!completed) closeIterator(iterator);
  }
}

/**
 * 把上游 signal 与本地 controller 的 signal 合成一个。
 *
 * 优先 `AbortSignal.any`（Node 20.3+ / 桌面端内置）；缺失时手写监听转发。
 *
 * @param {AbortSignal | undefined} upstream - 调用方的 signal。
 * @param {AbortSignal} local - 本插件自己的 signal。
 * @returns {AbortSignal} 任一 abort 即 abort 的 signal。
 */
export function fuseSignal(upstream, local) {
  if (upstream === undefined || upstream === null) return local;
  if (typeof AbortSignal === 'function' && typeof AbortSignal.any === 'function') {
    try {
      return AbortSignal.any([upstream, local]);
    } catch {
      // 落到手写实现。
    }
  }
  if (typeof AbortController !== 'function') return local;
  const fused = new AbortController();
  const abort = () => {
    try {
      fused.abort(upstream.aborted === true ? upstream.reason : local.reason);
    } catch {
      try {
        fused.abort();
      } catch {
        // 已 abort。
      }
    }
  };
  if (upstream.aborted === true || local.aborted === true) {
    abort();
    return fused.signal;
  }
  try {
    upstream.addEventListener('abort', abort, { once: true });
    local.addEventListener('abort', abort, { once: true });
  } catch {
    return local;
  }
  return fused.signal;
}

/**
 * 1.45.12：`adapterStream` 包装的函数标记与模块实例令牌。
 *
 * 同 `installAutoGuard`（1.45.11）：Cordis 的 service 每次访问都是新 Proxy，
 * `new WeakSet().has(llm)` 永远认不出「已经包过」，每次 apply / HMR 都会再叠一层。
 * 这里用跨代理可读的 Symbol 标记去重，并用实例令牌识别旧模块实例留下的 wrapper。
 */
const TIMEOUT_WRAPPER_MARK = Symbol.for('dsh-session-enhance.stream-timeouts-wrapper');

/** 包装所属的模块实例令牌（HMR 换模块后用于识别旧链）。 */
const TIMEOUT_INSTANCE_MARK = Symbol.for('dsh-session-enhance.stream-timeouts-instance');

/** 本模块实例令牌。 */
const TIMEOUT_INSTANCE = Object.freeze({ token: 'dsh-session-enhance/llm-timeouts' });

/**
 * 取一个可写的 llm 服务实例。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @returns {any} llm 服务，或 `undefined`。
 */
function llmServiceOf(ctx) {
  try {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined;
    return llm !== null && typeof llm === 'object' ? llm : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 在 llm 服务上安装超时包装。
 *
 * 优先 patch `adapterStream`（能在超时后真正取消 HTTP 请求）；该方法不可用时降级为
 * `llm/stream` 事件监听（只能快速失败）。重复安装幂等；llm 服务缺失时安静返回。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {{
 *   logger?: any,
 *   readPlan?: () => { firstByteMs?: number, idleMs?: number },
 *   diagnostics?: { record: (kind: 'first-byte' | 'idle', detail?: { provider?: string, model?: string, purpose?: string }) => void },
 * }} [deps] - 日志、计划读取器与超时诊断计数器。
 * @returns {{ mode: 'adapter' | 'event' | 'none', restore: () => void }} 安装结果与恢复函数。
 */
export function installLlmTimeouts(ctx, deps = {}) {
  const { logger, readPlan, diagnostics } = deps;
  const planOf = () => {
    try {
      // 取值域归一由 `readTimeoutPlan()`（或调用方的 readPlan）负责；这里只做有限性兜底，
      // 这样单元测试可以用毫秒级的小值驱动，而生产路径仍然拿到归一后的计划。
      const plan = typeof readPlan === 'function' ? readPlan() : undefined;
      const firstByte = typeof plan?.firstByteMs === 'number' ? plan.firstByteMs : Number(plan?.firstByteMs);
      const idle = typeof plan?.idleMs === 'number' ? plan.idleMs : Number(plan?.idleMs);
      return {
        firstByteMs: Number.isFinite(firstByte) && firstByte >= 0 ? Math.round(firstByte) : FIRST_BYTE_TIMEOUT_MS,
        idleMs: Number.isFinite(idle) && idle >= 0 ? Math.round(idle) : IDLE_TIMEOUT_MS,
      };
    } catch {
      return { firstByteMs: FIRST_BYTE_TIMEOUT_MS, idleMs: IDLE_TIMEOUT_MS };
    }
  };

  const llm = llmServiceOf(ctx);
  if (llm === undefined) return { mode: 'none', restore: () => {} };

  if (typeof llm.adapterStream === 'function') {
    let current = llm.adapterStream;
    // 1.45.12：HMR 自愈。旧的 wrapper 闭包仍引用旧的 diagnostics / readPlan / logger；
    // 删掉 own property 回落到官方方法后重新安装一层。
    const isOurPatch = typeof current?.name === 'string' && current.name === 'adapterStreamWithTimeouts';
    if (isOurPatch && current[TIMEOUT_INSTANCE_MARK] !== TIMEOUT_INSTANCE) {
      try {
        if (Reflect.deleteProperty(llm, 'adapterStream')) {
          const restored = llm.adapterStream;
          if (typeof restored === 'function' && restored !== current) {
            return installLlmTimeouts(ctx, deps);
          }
        }
      } catch {
        // 删除失败时下面按标记判断，绝不叠在旧 wrapper 上。
      }
    }
    current = llm.adapterStream;
    if (typeof current !== 'function') return { mode: 'none', restore: () => {} };
    if (current[TIMEOUT_WRAPPER_MARK] === true) {
      // 已装过：返回 no-op（不能再落到事件降级通道，否则同一请求会被套两层闸）。
      return { mode: 'adapter', restore: () => {} };
    }

    const original = current;
    /**
     * 替换后的 adapterStream：换 signal → 调用原方法 → 套超时。
     *
     * @param {any} options - `GenerateOptions`。
     * @param {any} [prepared] - 预解析的分发信息。
     * @returns {AsyncIterable<any>} 带超时的 chunk 流。
     */
    const wrapped = function adapterStreamWithTimeouts(options, prepared) {
      const plan = planOf();
      if (!(plan.firstByteMs > 0) && !(plan.idleMs > 0)) return original.call(this, options, prepared);

      let controller;
      try {
        controller = typeof AbortController === 'function' ? new AbortController() : undefined;
      } catch {
        controller = undefined;
      }

      let nextOptions = options;
      let callerSignal;
      if (options !== null && typeof options === 'object') {
        callerSignal = options.signal;
      }
      if (controller !== undefined && options !== null && typeof options === 'object') {
        try {
          nextOptions = { ...options, signal: fuseSignal(options.signal, controller.signal) };
        } catch {
          nextOptions = options;
        }
      }

      const inner = original.call(this, nextOptions, prepared);
      return enforceStreamTimeouts(inner, {
        firstByteMs: plan.firstByteMs,
        idleMs: plan.idleMs,
        controller,
        callerSignal,
        onTimeout: (kind, timeoutMs) => {
          try {
            const provider = typeof options?.provider === 'string' ? options.provider : '?';
            const model = typeof options?.model === 'string' ? options.model : '?';
            const purpose = typeof options?.purpose === 'string' ? options.purpose : '';
            diagnostics?.record?.(kind, { provider, model, purpose });
            logger?.warn?.(
              `[dsh-session-enhance] llm stream ${kind} timeout after ${timeoutMs}ms (provider=${provider}, model=${model}${purpose === '' ? '' : `, purpose=${purpose}`})`,
            );
          } catch {
            // 日志失败不影响收口。
          }
        },
      });
    };
    wrapped[TIMEOUT_WRAPPER_MARK] = true;
    wrapped[TIMEOUT_INSTANCE_MARK] = TIMEOUT_INSTANCE;

    try {
      llm.adapterStream = wrapped;
    } catch {
      return { mode: 'none', restore: () => {} };
    }
    // 只读标记：让「是否真的装上了」可以在真实 Loader 里被接线级探针读到
    // （单测与沙箱日志都看不到私有方法是否被替换）。
    try {
      Object.defineProperty(wrapped, 'dshSessionEnhanceStreamTimeouts', { value: true });
    } catch {
      // 冻结/受限环境：标记失败不影响功能。
    }

    /** 恢复原始方法（只在当前方法仍是本模块实例的包装时；Proxy 读取不能靠 `===`）。 */
    const restore = () => {
      try {
        const latest = llm.adapterStream;
        if (
          latest?.[TIMEOUT_WRAPPER_MARK] === true
          && latest?.[TIMEOUT_INSTANCE_MARK] === TIMEOUT_INSTANCE
        ) {
          llm.adapterStream = original;
        }
      } catch {
        // 服务已释放。
      }
    };
    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => restore, 'dsh-session-enhance: llm stream timeouts');
      }
    } catch {
      // 无 effect 的裸 ctx（测试）：由调用方自己 restore。
    }
    return { mode: 'adapter', restore };
  }

  if (typeof ctx?.on === 'function') {
    /**
     * 降级通道：只能快速失败，不能提前取消底层请求。
     *
     * @param {any} options - `GenerateOptions`。
     * @param {() => AsyncIterable<any>} next - waterfall 的下一环。
     * @returns {AsyncIterable<any>} 带超时的 chunk 流。
     */
    const listener = (options, next) => {
      const plan = planOf();
      const stream = next();
      if (!(plan.firstByteMs > 0) && !(plan.idleMs > 0)) return stream;
      return enforceStreamTimeouts(stream, {
        ...plan,
        callerSignal: options?.signal,
        onTimeout: (kind, timeoutMs) => {
          try {
            const provider = typeof options?.provider === 'string' ? options.provider : '?';
            const model = typeof options?.model === 'string' ? options.model : '?';
            diagnostics?.record?.(kind, { provider, model, purpose: options?.purpose });
            logger?.warn?.(`[dsh-session-enhance] llm stream ${kind} timeout after ${timeoutMs}ms (event fallback)`);
          } catch {
            // 日志失败不影响收口。
          }
        },
      });
    };
    let dispose = () => {};
    try {
      const result = ctx.on('llm/stream', listener);
      if (typeof result === 'function') {
        dispose = result;
      } else if (typeof ctx.effect === 'function') {
        ctx.effect(() => dispose, 'dsh-session-enhance: llm stream timeouts (event)');
      }
    } catch {
      return { mode: 'none', restore: () => {} };
    }
    return { mode: 'event', restore: () => dispose() };
  }

  return { mode: 'none', restore: () => {} };
}
