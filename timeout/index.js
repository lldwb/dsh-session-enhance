/**
 * 「超时配置」组件的 Host 半（Loader 行 `dsh-session-enhance-timeout`）。
 *
 * ## 它做什么
 *
 * 给会话里的模型请求加两道流式超时闸（实现在 `lib/llm/timeouts.mjs`）：
 *
 * - `streamFirstByteTimeoutMs`：请求开始 → 第一个数据块的最长等待，默认 120 秒；
 * - `streamIdleTimeoutMs`：两个数据块之间的最大间隔，默认 180 秒。
 *
 * 两项配置均以毫秒存储、按秒设置，范围 0–600 秒；`0` 表示关闭该道闸。
 * 字段都是 volatile：组件设置页保存后下一次请求立即按新值执行。
 *
 * ## 为什么是独立组件（独立 Loader 行）
 *
 * 不需要流式超时的用户只要停用这一行，两道闸就不会安装；不影响会话查询、压缩、分享、
 * 中断重试、侧边提问、谷峰插件、内存卸载与电脑操作免确认。组件本身没有模型工具；
 * `llm` 服务可能晚于本行就绪，因此通过 `ctx.inject(['llm'])` 等它出现后再安装
 * （之前诊断 `mode='none'`，不会一次性判死）；装好后 `adapterStream` 优先，缺失时降级到
 * `llm/stream` 事件通道并告警。
 *
 * ## 诊断与旧配置
 *
 * 诊断由本组件通过 `registerLlmTimeoutDiagnostics` 注册，主组件的 `context/diag`
 * 在组件挂载时读取 `llmTimeouts` 字段，停用时省略。旧 profile 写在主行的
 * `streamFirstByteTimeoutMs` / `streamIdleTimeoutMs` 通过共享兼容桥继续作为回退值生效：
 * 本组件行显式配置的字段优先于主行旧值。
 *
 * ## 依赖
 *
 * | 服务 | 用途 | 缺失时 |
 * |---|---|---|
 * | `llm` | 包装 `adapterStream` 或监听 `llm/stream` | 服务未就绪时等待注入；注入后缺 `adapterStream` 降级事件通道并告警 |
 * | `settings` | 声明自绘页策略 | 可选，缺失时仍可运行 |
 *
 * @module dsh-session-enhance/timeout
 */

import z from '@deepseek-ai/schemastery';

import { BUILD } from '../lib/build.mjs';
import { readOption } from '../lib/compact/options.mjs';
import {
  FIRST_BYTE_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  createTimeoutDiagnostics,
  installLlmTimeouts,
  readLegacyTimeoutConfig,
  readTimeoutPlan,
  registerLlmTimeoutDiagnostics,
} from '../lib/llm/timeouts.mjs';

/** Cordis 插件名：与 Loader 行的 `name` 一致。 */
export const name = 'dsh-session-enhance/timeout';

/** 不注册模型工具；`llm` 在 apply 内用可选 `ctx.inject(['llm'])` 延迟安装。 */
export const inject = [];

export { BUILD };

/**
 * 插件配置（schemastery）。
 *
 * 两个字段都是 volatile（设置页保存后热更新）；毫秒存储，界面按秒编辑。
 */
export const Config = z.object({
  streamFirstByteTimeoutMs: z.number().default(FIRST_BYTE_TIMEOUT_MS).volatile(),
  streamIdleTimeoutMs: z.number().default(IDLE_TIMEOUT_MS).volatile(),
});

/**
 * 判断本组件行的原始配置是否显式写了某个字段。
 *
 * 真实 Loader 的 `ctx.fiber.rawConfig` 是本次激活的原始行配置（volatile 热更新时也会刷新），
 * 因此能区分「用户显式保存了默认值」与「字段缺省」；没有 fiber 的测试替身按显式配置处理。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {string} key - 配置键。
 * @returns {boolean} 是否显式配置。
 */
function hasExplicitConfig(ctx, key) {
  let fiber;
  try {
    fiber = ctx?.fiber;
  } catch {
    fiber = undefined;
  }
  // 没有真实 fiber 的测试替身：按当前配置值处理（无法区分用户层）。
  if (fiber === undefined || fiber === null) return true;
  try {
    const raw = fiber.rawConfig ?? fiber.config;
    if (raw === undefined || raw === null) return false;
    if (typeof raw !== 'object') return false;
    return Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined && raw[key] !== null;
  } catch {
    return false;
  }
}

/**
 * 读取某项超时：本组件行显式配置优先，其次旧主行兼容值，最后 schema 默认值。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {any} config - 本组件配置。
 * @param {string} key - 本组件字段名。
 * @param {'firstByteMs' | 'idleMs'} legacyKey - 旧主行读取器返回的键。
 * @param {number} fallback - 默认毫秒值。
 * @returns {unknown} 待归一的原始值。
 */
function readConfiguredTimeout(ctx, config, key, legacyKey, fallback) {
  if (hasExplicitConfig(ctx, key)) return readOption(config, key, fallback);
  const legacy = readLegacyTimeoutConfig();
  if (legacy[legacyKey] !== undefined && legacy[legacyKey] !== null) return legacy[legacyKey];
  return readOption(config, key, fallback);
}

/**
 * 注册「超时配置」组件。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {any} [config] - 已解析的插件配置（`Config` 的实例）。
 * @returns {void}
 */
export function apply(ctx, config = new Config({})) {
  const readPlan = () => readTimeoutPlan(
    () => readConfiguredTimeout(
      ctx,
      config,
      'streamFirstByteTimeoutMs',
      'firstByteMs',
      FIRST_BYTE_TIMEOUT_MS,
    ),
    () => readConfiguredTimeout(
      ctx,
      config,
      'streamIdleTimeoutMs',
      'idleMs',
      IDLE_TIMEOUT_MS,
    ),
  );

  const timeoutDiagnostics = createTimeoutDiagnostics();
  let llmTimeouts = { mode: 'none', restore: () => {} };
  const warnedModes = new Set();
  const warnDegraded = (mode) => {
    if (mode === 'event' && !warnedModes.has('event')) {
      warnedModes.add('event');
      ctx.logger?.warn?.(
        '[dsh-session-enhance/timeout] llm stream timeouts degraded to llm/stream listener (llm.adapterStream missing): fail-fast works, but the underlying request is not cancelled early',
      );
    } else if (mode === 'none' && !warnedModes.has('none')) {
      warnedModes.add('none');
      ctx.logger?.warn?.(
        '[dsh-session-enhance/timeout] llm stream timeouts are NOT installed (llm service unavailable and llm/stream listener missing): streamFirstByteTimeoutMs / streamIdleTimeoutMs will have no effect',
      );
    }
  };

  /**
   * 在拿到 `llm` 服务的上下文上安装超时包装。
   *
   * `llm` 服务可能晚于本插件行提供（真实 Loader 中本行 `inject=[]`，启动时
   * `ctx.get('llm')` 可能还是 undefined）；因此组件优先用 `ctx.inject(['llm'])`
   * 等它出现后再安装，而不是在 apply 里一次性判定 `mode='none'` 后永久失效。
   *
   * @param {any} targetCtx - 已能取到 `llm` 的上下文。
   * @returns {() => void} 释放函数（还原原方法并清空诊断模式）。
   */
  const installOn = (targetCtx) => {
    let installed;
    try {
      installed = installLlmTimeouts(targetCtx, {
        logger: targetCtx?.logger ?? ctx.logger,
        readPlan,
        diagnostics: timeoutDiagnostics,
      });
    } catch (error) {
      warnDegraded('none');
      ctx.logger?.warn?.(
        `[dsh-session-enhance/timeout] failed to install llm stream timeouts: ${String(error?.message ?? error)}`,
      );
      return () => {};
    }
    llmTimeouts = installed;
    warnDegraded(installed.mode);
    ctx.logger?.info?.(
      `dsh-session-enhance/timeout: llm stream timeouts installed (mode=${installed.mode}, build=${BUILD})`,
    );
    return () => {
      if (llmTimeouts === installed) llmTimeouts = { mode: 'none', restore: () => {} };
      try {
        installed.restore?.();
      } catch {
        // 服务已释放。
      }
    };
  };

  if (typeof ctx.inject === 'function' && ctx.fiber !== undefined && ctx.fiber !== null) {
    ctx.inject(['llm'], (llmCtx) => {
      const dispose = installOn(llmCtx);
      const effectOwner = typeof llmCtx?.effect === 'function' ? llmCtx : ctx;
      if (typeof effectOwner?.effect === 'function') {
        effectOwner.effect(() => dispose, 'dsh-session-enhance/timeout: llm stream timeouts');
      }
    });
  } else {
    // 测试替身 / 无 fiber 环境：直接安装；真实 Loader 走上面的延迟注入。
    const dispose = installOn(ctx);
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => dispose, 'dsh-session-enhance/timeout: llm stream timeouts');
    }
  }

  /** `context/diag` 读取的超时快照（模式 + 生效值 + 计数/最近一次）。 */
  const readDiagnostics = () => ({
    mode: llmTimeouts.mode,
    ...readPlan(),
    ...timeoutDiagnostics.snapshot(),
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => registerLlmTimeoutDiagnostics(readDiagnostics),
      'dsh-session-enhance: llm timeout diagnostics',
    );
  }

  // 设置页由浏览器半自绘（组件行的配置卡片），关掉自动生成页避免双页。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (settingsCtx) => {
      settingsCtx.effect(
        () => settingsCtx.settings.configure({ auto: false }, ctx.fiber),
        'dsh-session-enhance/timeout: settings presentation policy',
      );
    });
  }

  ctx.logger?.info?.(
    `dsh-session-enhance/timeout: ready (llm stream timeouts, build=${BUILD})`,
  );
}
