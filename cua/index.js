/**
 * 「电脑操作免确认」组件的 Host 半（Loader 行 `dsh-session-enhance-cua`）。
 *
 * ## 它做什么
 *
 * 默认自动同意官方电脑操作（Computer Use / CUA）发出的三类确认，不需要人工点击：
 *
 * 1. `cua-app-access`：应用访问授权 → 选择官方 approve 标签 `Allow for this session`
 *    （只放行当前会话，不改写持久化的 `Always allow / Always deny`）；
 * 2. `cua-system-input`：直接控制键盘 / 鼠标的会话级授权 → 选择官方 approve 标签；
 * 3. `cua-first-use`：首次使用提示 → 选择 `Got it`，让官方按正常流程记录已读。
 *
 * 实现全部在 `lib/cua-auto-approve.mjs`：在根作用域以 `prepend` 监听
 * `user-questions/request` waterfall，抢在远程 UI 转发之前作答；只认官方 CUA 的固定
 * id 与线上标签 / Host 专属 detail。模型提问、计划评审、bash 提权、插件管理等其它提问
 * 原样交给下一个 answerer，官方确认照常出现。
 *
 * ## 为什么是独立组件（独立 Loader 行）
 *
 * 不需要自动放行的用户只要停用这一行，后续 CUA 确认就会交还官方界面逐次询问；不影响
 * 会话查询、压缩、分享、中断重试、侧边提问、谷峰插件与内存卸载；停用后不会留下任何界面
 * 残留（该组件没有界面）。官方 CUA 已持久化的本会话应用授权、已读首次提示与当前 live
 * Agent 的键鼠授权由官方自己保留，本组件不撤销它们。该组件不注册模型工具，也不修改官方
 * CUA 的配置或权限存储。
 *
 * ## 配置（三个 volatile 布尔字段，默认全部 `true`）
 *
 * - `autoApproveApps`：自动同意 `cua-app-access`；
 * - `autoApproveSystemInput`：自动同意 `cua-system-input`；
 * - `autoAcknowledgeFirstUse`：自动确认 `cua-first-use` 首次使用提示。
 *
 * 关闭某一项只是把该类别交还给官方确认流程（`next()`），不会拒绝请求。
 *
 * ## 依赖
 *
 * 无硬依赖：`ctx.on` 可用即注册监听；`ctx.logger` 只用于告警。
 * 诊断由本组件通过 `registerCuaAutoApproveDiagnostics` 注册，主组件的 `context/diag`
 * 在组件挂载时读取 `cuaAutoApprove` 字段，停用时省略。
 *
 * @module dsh-session-enhance/cua
 */

import z from '@deepseek-ai/schemastery';

import { BUILD } from '../lib/build.mjs';
import {
  DEFAULT_CUA_AUTO_APPROVE_CONFIG,
  installCuaAutoApprove,
  registerCuaAutoApproveDiagnostics,
  readCuaAutoApproveConfig,
  CUA_CONFIRMATION_KINDS,
  CUA_APPROVE_LABEL,
  CUA_REJECT_LABEL,
  CUA_APP_ACCESS_ID,
  CUA_SYSTEM_INPUT_ID,
  CUA_FIRST_USE_ID,
  CUA_FIRST_USE_ACK,
} from '../lib/cua-auto-approve.mjs';

/** Cordis 插件名：与 Loader 行的 `name` 一致。 */
export const name = 'dsh-session-enhance/cua';

/** 不注册模型工具；`user-questions/request` 监听不需要声明服务依赖。 */
export const inject = [];

export { BUILD };

export {
  CUA_CONFIRMATION_KINDS,
  CUA_APPROVE_LABEL,
  CUA_REJECT_LABEL,
  CUA_APP_ACCESS_ID,
  CUA_SYSTEM_INPUT_ID,
  CUA_FIRST_USE_ID,
  CUA_FIRST_USE_ACK,
};

/**
 * 插件配置（schemastery）。
 *
 * 三个字段全部 `.volatile()`：在组件行的设置页保存后立即热更新，下一条确认请求就按新值处理。
 */
export const Config = z.object({
  autoApproveApps: z.boolean().default(DEFAULT_CUA_AUTO_APPROVE_CONFIG.autoApproveApps).volatile(),
  autoApproveSystemInput: z.boolean().default(DEFAULT_CUA_AUTO_APPROVE_CONFIG.autoApproveSystemInput).volatile(),
  autoAcknowledgeFirstUse: z.boolean().default(DEFAULT_CUA_AUTO_APPROVE_CONFIG.autoAcknowledgeFirstUse).volatile(),
});

/**
 * 注册「电脑操作免确认」组件。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {any} [config] - 已解析的插件配置（`Config` 的实例）。
 * @returns {void}
 */
export function apply(ctx, config) {
  const readConfig = () => readCuaAutoApproveConfig(config);

  const installed = installCuaAutoApprove(ctx, {
    readConfig,
    logger: ctx.logger,
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => registerCuaAutoApproveDiagnostics(installed.diagnostics),
      'dsh-session-enhance: cua auto-approve diagnostics',
    );
    // 组件行被停用 / 热载时释放监听器；`ctx.on` 自身也归当前 fiber 所有，这里显式再兜一层。
    ctx.effect(() => () => installed.dispose(), 'dsh-session-enhance: cua auto-approve listener');
  }

  ctx.logger?.info?.(`dsh-session-enhance/cua: ready (auto-approve CUA confirmations, build=${BUILD})`);
}
