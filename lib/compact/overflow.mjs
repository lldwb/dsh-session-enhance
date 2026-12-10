/**
 * 「上下文超限」失败的识别。
 *
 * ## 为什么需要它
 *
 * DSH 的适配器只对**部分**上游文案给出规范错误码 `CONTEXT_WINDOW_EXCEEDED`。
 * 真实日志里同一类「请求比模型窗口还大」的失败至少出现过四种上游文案，
 * 而被记成了两种 code：
 *
 * | 上游文案 | 记录到的 code |
 * |---|---|
 * | `this model's maximum context length is N tokens, but the prompt contains M input tokens` | `CONTEXT_WINDOW_EXCEEDED` |
 * | `This model's maximum context length is N tokens. However, you requested M tokens` | `CONTEXT_WINDOW_EXCEEDED` |
 * | `Input too long: model limit N tokens, requested M tokens` | **`INVALID_REQUEST`** |
 * | `The input is longer than the model's context length` | **`INVALID_REQUEST`** |
 *
 * 只按 `code === 'CONTEXT_WINDOW_EXCEEDED'` 做溢出恢复，会漏掉后两类——而它们
 * 与第一类完全同义：重发同一个请求永远不会成功，必须先压缩再重试。
 *
 * ## 判据
 *
 * 1. `code === 'CONTEXT_WINDOW_EXCEEDED'` → 直接认定；
 * 2. 否则看**文案**：命中「上下文/窗口/输入超长」的明确措辞 → 认定；
 * 3. 明确的限流/配额文案 → 排除（不能把 429/余额不足当成溢出）。
 *
 * 第 2 条不要求 `status === 400`：优先相信文案本身，避免某个提供方把 413/`HTTP_400`
 * 包了别的状态码时漏判；文案措辞都足够具体（含 context length / 窗口 token 数），
 * 误判风险集中在本文件顶部的模式表里，测试会逐条钉住。
 *
 * @module dsh-session-enhance/lib/compact/overflow
 */

/**
 * 明确表示「请求/输入超出模型上下文窗口」的文案。
 *
 * 覆盖面刻意与官方两个分类器对齐（`@deepseek-ai/dsh-llm` 的
 * `isContextWindowExceededError` 与 pi-ai 的 `OVERFLOW_PATTERNS`），
 * 再补上本工作区真实出现过的网关措辞（`Input too long: model limit …`、
 * `prompt contains … input tokens`）。
 */
export const OVERFLOW_PATTERNS = Object.freeze([
  // "context length exceeded" / "context_window_exceeded" / "context-length-limit exceeded"
  /context[\s_-](?:length|window)[\s_-]?(?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]?exceeded)/i,
  // "maximum context length" / "max allowed context window"
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i,
  // "this model's maximum context length is 1048576 tokens"
  /\bmaximum\s+context\s+length\s+is\s+[\d,]+/i,
  // "This model's maximum prompt length is 131072 but the request contains 537812 tokens"（xAI）
  /\bmaximum\s+prompt\s+length\s+is\s+[\d,]+/i,
  // "the prompt contains 1049641 input tokens"
  /\bprompt\s+contains\s+[\d,]+\s+input\s+tokens\b/i,
  // "Input too long: model limit 1048576 tokens, requested 1052445 tokens"
  /\binput\s+too\s+long\b/i,
  // "The input is longer than the model's context length"
  /\binput\s+is\s+longer\s+than\s+(?:the\s+)?model'?s\s+context\s+length\b/i,
  // "prompt is too long"
  /\bprompt\s+(?:is\s+)?too\s+long\b/i,
  // "request/prompt/input too large for the model's context"
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context\b/i,
  // "input/prompt exceeds the model's context length/window"
  /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i,
  // provider-explicit codes
  /\brequest_too_large\b/i,
  /\bcontext_length_exceeded\b/i,
  /\bmodel_context_window_exceeded\b/i,
  // Anthropic 413 body wording
  /\brequest\s+exceeds\s+the\s+maximum\s+size\b/i,
  // "Prompt has 90000 tokens, but the configured context size is 8192 tokens"（DS4）
  /\bprompt\s+has\s+[\d,]+\s+tokens?,\s+but\s+the\s+configured\s+context\s+size\s+is\s+[\d,]+\s+tokens?/i,
]);

/**
 * 与上下文超限无关的文案（限流、配额、认证）。
 *
 * 命中这里时**绝不**按溢出处理：例如 Bedrock 的
 * `ThrottlingException: Too many tokens, please wait before trying again.`
 * 会命中 pi-ai 的 `too many tokens` 兜底模式，但它属于限流。
 */
const NON_OVERFLOW_DETAIL =
  /rate[\s_-]?limit|too\s+many\s+requests|throttl|insufficient[\s_-]+(?:quota|balance|credits?)|exceed[^\n]{0,20}quota/i;

/** 规范错误码（与 `@deepseek-ai/dsh-llm` 的常量同值）。 */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED';

/**
 * 安全读取一个字符串属性（getter 抛错也不能把识别流程带崩）。
 *
 * @param {unknown} value - 宿主对象。
 * @param {string} key - 属性名。
 * @returns {string | undefined} 字符串值。
 */
function stringField(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    const field = /** @type {Record<string, unknown>} */ (value)[key];
    return typeof field === 'string' && field !== '' ? field : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 安全读取一个数字属性。
 *
 * @param {unknown} value - 宿主对象。
 * @param {string} key - 属性名。
 * @returns {number | undefined} 数字值。
 */
function numberField(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    const field = /** @type {Record<string, unknown>} */ (value)[key];
    return typeof field === 'number' && Number.isFinite(field) ? field : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把「失败对象 / Error / 任意抛出值」归一成 `{ code, message, status }`。
 *
 * 会沿 `cause` 链最多走 4 层，并把 `failure`（`LlmError` 的自有字段）一起收集：
 * 适配器既可能抛 `LlmError`（`code` 在顶层），也可能抛包装错误（真实原因在
 * `cause` 里），两种都要能被识别。
 *
 * @param {unknown} value - 失败对象、Error 或抛出值。
 * @returns {{ code?: string, message?: string, status?: number }} 归一结果。
 */
export function failureFacts(value) {
  /** @type {{ code?: string, message?: string, status?: number }} */
  const facts = {};
  const seen = new Set();
  let current = value;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current === null || current === undefined || seen.has(current)) break;
    if (typeof current !== 'object') {
      if (facts.message === undefined) facts.message = safeString(current);
      break;
    }
    seen.add(current);
    // LlmError 把 provider 事实放在自有 `failure` 上：优先读它。
    let carrier = current;
    try {
      const nested = /** @type {Record<string, unknown>} */ (current).failure;
      if (nested !== null && typeof nested === 'object') carrier = nested;
    } catch {
      // 读取失败就用当前对象。
    }
    if (facts.code === undefined) facts.code = stringField(carrier, 'code');
    if (facts.message === undefined) facts.message = stringField(carrier, 'message');
    if (facts.status === undefined) facts.status = numberField(carrier, 'status');
    try {
      current = /** @type {Record<string, unknown>} */ (current).cause;
    } catch {
      break;
    }
  }
  return facts;
}

/**
 * 把任意值渲染成短文本（日志用），任何异常都不能冒泡。
 *
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function safeString(value) {
  try {
    return String(value);
  } catch {
    return '<unrenderable>';
  }
}

/**
 * 文案本身是否在描述「上下文超限」。
 *
 * @param {unknown} detail - 上游错误文案。
 * @returns {boolean} 是超限文案则 true。
 */
export function isOverflowDetail(detail) {
  if (typeof detail !== 'string' || detail === '') return false;
  if (NON_OVERFLOW_DETAIL.test(detail)) return false;
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(detail));
}

/**
 * 判断一个失败是否属于「上下文超限」（可恢复：压缩后重试）。
 *
 * 接受 `agent/request-error` 的 `failure`（`{ code, message, status }`）、
 * `LlmError`、普通 `Error`、或适配器抛出的包装错误。
 *
 * @param {unknown} value - 失败对象 / Error / 抛出值。
 * @returns {boolean} 属于上下文超限则 true。
 */
export function isOverflowFailure(value) {
  const { code, message } = failureFacts(value);
  if (code === CONTEXT_WINDOW_EXCEEDED_CODE) return true;
  return isOverflowDetail(message);
}

/**
 * 是否是「JS 调用栈溢出」类错误（`RangeError: Maximum call stack size exceeded`）。
 *
 * 真实事故：对一份 1.4K 节点 / 2.1M 字符的会话做**官方单次摘要**时，
 * `compaction/end.error` 就是这句 `Maximum call stack size exceeded`——它不是提供方
 * 400，也不是超限，而是压缩路径在 JS 里炸了。分块摘要（更小的请求）在同一份输入上
 * 能正常工作，所以这类错误应当像超限一样**回退到分块**，而不是直接把压缩判死。
 *
 * @param {unknown} value - 失败对象 / Error / 抛出值。
 * @returns {boolean} 是栈溢出则 true。
 */
export function isStackOverflowError(value) {
  const { message } = failureFacts(value);
  const text = message ?? '';
  if (/maximum\s+call\s+stack\s+size\s+exceeded/i.test(text)) return true;
  try {
    return value instanceof RangeError && /call\s+stack/i.test(text);
  } catch {
    return false;
  }
}

/**
 * 是否是「摘要被输出上限截断」（`MAX_TOKENS`）类失败。
 *
 * 两个来源都算：
 * 1. 官方单次摘要：`summarization truncated at the token cap (incomplete checkpoint)`，`code === 'MAX_TOKENS'`；
 * 2. 本插件分块摘要：`segment summary hit the token cap with no text`，同样带 `code === 'MAX_TOKENS'`。
 *
 * 这类失败的语义是「这一次请求的输出预算不够」，**不是**输入超窗；换一条更小的输入
 * （分块/二分）或更大的输出上限就有机会成功，所以归入「可回退」而不是终局失败。
 *
 * 真实现场（session-9c876ab3，2026-12-09）：分段摘要继承会话 `reasoningEffort: "max"`，
 * 8192 的输出上限被 reasoning 吃满、正文为空，每次压缩都在 2–6 分钟后以这条错误判死。
 *
 * @param {unknown} value - 失败对象 / Error / 抛出值。
 * @returns {boolean} 是输出上限类失败则 true。
 */
export function isMaxTokensFailure(value) {
  const { code, message } = failureFacts(value);
  if (code === 'MAX_TOKENS') return true;
  return /token\s+cap|truncated\s+at\s+the\s+token\s+cap|hit\s+the\s+output\s+cap/i.test(message ?? '');
}

/**
 * 是否是「换一条更小的输入 / 更大的输出预算就能再试一次」的摘要失败。
 *
 * 覆盖三类：
 * - 上下文超限（{@link isOverflowFailure}）：分块/二分后能过；
 * - JS 栈溢出（{@link isStackOverflowError}）：官方单次路径在极端输入上会炸，
 *   同一份输入分块正常；
 * - 输出上限截断（{@link isMaxTokensFailure}）：换更小的输入或更大的输出上限。
 *
 * 只用于**摘要调用自身**的失败分类；认证/配额/工具协议错误不在此列。
 *
 * @param {unknown} value - 失败对象 / Error / 抛出值。
 * @returns {boolean} 可回退则 true。
 */
export function isRecoverableSummaryFailure(value) {
  return isOverflowFailure(value) || isStackOverflowError(value) || isMaxTokensFailure(value);
}

/**
 * 是否是「请求超时」类失败（`code: 'TIMEOUT'` / 明确的 timeout 文案）。
 *
 * 1.43.0：单次摘要放大到「窗口 × 0.5」后，超大单次请求可能比小分块更容易慢到超时。
 * 这类失败**对单次摘要**应按可回退处理（退到分块），因为分块是更小的请求；
 * 但对**段摘要**不应这样处理（段变小不会让超时消失，那是上游慢）。
 *
 * @param {unknown} value - 失败对象 / Error / 抛出值。
 * @returns {boolean} 是超时则 true。
 */
export function isTimeoutFailure(value) {
  const { code, message } = failureFacts(value);
  if (code === 'TIMEOUT') return true;
  return /\b(timed?\s*out|timeout|idle timeout)\b/i.test(message ?? '');
}

/**
 * 生成一条可读的失败描述（日志/诊断用，截断到 300 字符）。
 *
 * @param {unknown} value - 失败对象 / Error / 抛出值。
 * @returns {{ code: string | null, status: number | null, message: string, overflow: boolean }} 描述。
 */
export function describeFailure(value) {
  const { code, message, status } = failureFacts(value);
  const text = message ?? safeString(value);
  return {
    code: code ?? null,
    status: status ?? null,
    message: text.length > 300 ? `${text.slice(0, 300)}…` : text,
    overflow: isOverflowFailure(value),
  };
}

/**
 * 这次失败是不是**暂时性的上游问题**（值得带退避重试）。
 *
 * 现场依据（2026-12-02，跨 7 个会话统计）：近期 9 次压缩失败里 **8 次是 429/503**
 * （`Upstream rate limit exceeded` / `Service temporarily unavailable`），
 * 剩下 1 次是客户端 abort。也就是说用户看到「Compaction could not produce a useful summary」
 * 的原因绝大多数**不是压缩逻辑有问题，而是模型服务当时不可用**——这种失败重试一次通常就好了，
 * 而官方压缩只给一次机会（`compactionRetries` 默认 1，且不为 5xx 单独退避）。
 *
 * ## 1.45.0：补上 `terminated`（全库取证发现的未覆盖失败类）
 *
 * 全库 2737 份会话日志取证（`scripts/audit-compaction.mjs`）：压缩失败 455 次里，
 * `terminated` 与 `Connection error.` 合计 28 次。`terminated` 是 Node `fetch`/undici
 * 在**连接被对端或中间代理断开**时抛出的裸错误（无 code、无 status），语义上与
 * `ECONNRESET` / `socket hang up` 完全同类：上游或网络抖了一下，重试一次通常就好。
 *
 * 旧实现不认它 → 被归入「确定性失败」→ 触发 15 分钟冷却（`DETERMINISTIC_FAILURE_COOLDOWN_MS`）
 * 并在 journal 里记 `failureKind: deterministic`。真实后果：会话 333917ef 的压缩日志里
 * **949 次** `chunked-failed: terminated` 全部落在这个分支上——一个本该「退避几秒重试」
 * 的网络抖动，被当成了「同样的输入重试必然同样失败」。
 *
 * 判据只认**明确可恢复**的信号；拿不准的一律返回 false（宁可让用户看到失败，也不要盲目重试：
 * 压缩是重请求，无脑重试会放大限流）。
 *
 * @param {unknown} error - 抛出的错误或官方返回的 error 文本。
 * @returns {boolean} true = 暂时性，可退避重试。
 */
export function isTransientUpstreamFailure(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message === '') return false;
  // 客户端主动取消 / 超时：不是上游问题，重试只会再等一遍。
  if (/abort|cancel/i.test(message)) return false;
  // 上下文超限：重试必然再失败（那是压缩输入预算的问题，不是服务不可用）。
  if (/maximum context length|context_length_exceeded|CONTEXT_WINDOW_EXCEEDED|too many tokens/i.test(message)) return false;
  // 明确的暂时性信号。
  // 1.45.0：`terminated`（undici 连接被断开）与 `fetch failed`（Node 18+ 的网络层兜底文案）
  // 都属于「连接层抖动」，与 econnreset / socket hang up 同类。
  //
  // `terminated` 刻意只认**整条消息就是它**的形态（undici 抛的是裸 `TypeError: terminated`）：
  // 宽泛的 `\bterminated\b` 会把「the operation was terminated by the user」这类
  // **用户主动中止**误判成可重试——那正是上面 `abort|cancel` 要排除的情形。
  if (/^\s*(?:typeerror:\s*)?terminated\s*$/i.test(message)) return true;
  return /\b(429|500|502|503|504)\b|rate limit|too many requests|temporarily unavailable|service unavailable|upstream_error|overloaded|connection error|econnreset|econnrefused|etimedout|socket hang up|network error|fetch failed/i.test(message);
}

/**
 * 退避时长（毫秒）：指数退避 + 抖动，且有上限。
 *
 * @param {{ attempt?: number, baseMs?: number, maxMs?: number, random?: () => number }} [input] - 参数。
 * @returns {number} 建议等待毫秒数。
 */
export function retryBackoffMs({ attempt = 1, baseMs = 800, maxMs = 8_000, random = Math.random } = {}) {
  const index = Math.max(0, Math.floor(Number(attempt) || 1) - 1);
  const raw = Math.min(maxMs, baseMs * 2 ** index);
  // 抖动 ±25%：多个会话同时重试时避免一起再撞限流。
  const jitter = (random() - 0.5) * 0.5 * raw;
  return Math.max(0, Math.round(raw + jitter));
}

/**
 * 是否是「在 Session 的 append 发布窗口内又去 append」的重入错误。
 *
 * 现场（2026-12-04，session-3ddd97d9）：`session/event` 监听器里直接调用
 * `compactIfNeeded('context-overflow')`，它第一件事是 `session.append('compaction/start')`，
 * Session 的重入保护直接拒绝：
 *
 *   Error: session append cannot reenter while another append is being published
 *
 * 这不是上游问题、也不是压缩逻辑问题，而是**监听器写会话的时机错误**；
 * 必须把整段写操作推迟到发布窗口之外（宏任务），并把这类错误单独识别出来，
 * 否则只会得到一条不可见的 warn（旧实现就是如此，51 次重试零痕迹）。
 *
 * @param {unknown} error - 抛出的错误。
 * @returns {boolean} 是该类重入错误则 true。
 */
export function isSessionReentryError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message === '') return false;
  return /append cannot reenter|cannot reenter while another append|reenter while another append/i.test(message);
}

/**
 * 可被 `AbortSignal` 取消的等待。
 *
 * @param {number} ms - 毫秒。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @returns {Promise<boolean>} true = 等满；false = 被取消。
 */
function sleepWithSignal(ms, signal) {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    /** 完成一次（幂等）。 */
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(value);
    }
    /** 取消回调。 */
    function onAbort() {
      finish(false);
    }
    const timer = setTimeout(() => finish(true), Math.max(0, ms));
    // 1.45.2：**刻意不 unref**。
    //
    // 这里是「压缩重试的退避等待」，后面还有一个必须完成的摘要请求 —— 属于
    // 「进程必须等它做完」的工作，不是可丢弃的后台任务。原先 unref 之后，
    // 宿主空闲（没有其它活跃句柄）时事件循环会直接排空，这个 Promise 永远不 resolve，
    // 压缩就静默挂死。测试里表现为
    // `Promise resolution is still pending but the event loop has already resolved`，
    // 连带 11 条用例被 cancelledByParent。
    //
    // `unref` 只该用在「进程退出时丢掉也无妨」的定时器上（见 lib/offpeak/controller.mjs
    // 的轮询与 followup 兜底），不能用在「等它才能继续」的链路上。
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * 以有界退避重试一个「可能撞上游暂时性故障」的异步操作。
 *
 * ## 为什么需要它
 *
 * `llm-retry` 只挂在 agent loop 的 `agent/request-error` 事件上；压缩摘要走的是
 * 压缩引擎内**独立**的 `ctx.llm.stream()` 调用（见随附包 `summarizeWithLlm`），
 * 不经过 agent loop —— 所以摘要调用的一次 429/503 **从来没有被任何一层重试过**。
 * 现场（2026-12-04，`session-3ddd97d9`）：手动 `/compact` 的唯一一次摘要请求在 121 秒后
 * 拿到 `503 Service temporarily unavailable`，整次压缩直接判死，用户只看到
 * 「Compaction could not produce a useful summary.」。
 *
 * ## 语义（刻意保守）
 *
 * - 只重试 {@link isTransientUpstreamFailure} 认定的错误；上下文超限、abort、其它错误
 *   **立刻抛出**（超限要靠分块/剪枝，重试只会再失败一次）；
 * - 快速失败（本次调用 < `slowMs`）最多 `attempts` 次；慢失败（≥ `slowMs`）最多
 *   `slowAttempts` 次 —— 上游半死时重试会成倍放大等待，只给一次机会；
 * - 每次重试前按 {@link retryBackoffMs} 退避，等待可被 `signal` 取消；
 * - 全部尝试失败后抛**最后一个错误**（保留原始 code/message/status）。
 *
 * @param {() => Promise<any>} operation - 要执行的操作。
 * @param {{
 *   signal?: AbortSignal,
 *   attempts?: number,
 *   slowAttempts?: number,
 *   slowMs?: number,
 *   baseMs?: number,
 *   maxMs?: number,
 *   label?: string,
 *   log?: (level: 'debug'|'info'|'warn', message: string) => void,
 *   now?: () => number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>,
 * }} [options] - 参数。
 * @returns {Promise<any>} 操作结果。
 */
export async function retryTransient(operation, options = {}) {
  const {
    signal,
    attempts = 3,
    slowAttempts = 2,
    slowMs = 5_000,
    baseMs = 800,
    maxMs = 8_000,
    label = 'operation',
    log = () => {},
    now = () => Date.now(),
    sleep = sleepWithSignal,
  } = options;
  let calls = 0;
  let slowCalls = 0;
  for (;;) {
    if (signal?.aborted === true) {
      const reason = signal.reason;
      throw reason instanceof Error ? reason : new Error(`${label} aborted`);
    }
    calls += 1;
    const startedAt = now();
    try {
      return await operation();
    } catch (error) {
      const elapsed = Math.max(0, now() - startedAt);
      const slow = elapsed >= slowMs;
      if (slow) slowCalls += 1;
      const transient = isTransientUpstreamFailure(error);
      const budget = slow ? slowCalls < slowAttempts : calls < attempts;
      if (!transient || !budget || signal?.aborted === true) throw error;
      const waitMs = retryBackoffMs({ attempt: calls, baseMs, maxMs });
      log(
        'warn',
        `[dsh-session-enhance/compact] ${label} hit a transient upstream failure `
          + `(${String(error?.message ?? error).slice(0, 120)}); retrying in ${waitMs} ms `
          + `(attempt ${calls}, ${Math.round(elapsed / 1000)}s this try)`,
      );
      if ((await sleep(waitMs, signal)) === false) throw error;
    }
  }
}
