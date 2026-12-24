/**
 * 「内存卸载」组件的 Host 半（Loader 行 `dsh-session-enhance-memory`）。
 *
 * ## 它做什么
 *
 * 宿主内存卫生巡检（`lib/memory-hygiene.mjs`，启动立即跑一次，此后每 10 秒一次）：
 *
 * 1. 解除 `storageDomain` 各域 `onClosed` 闭包对 `loadAll()` 快照的保留；
 * 2. 裁剪冷会话的大型投影缓存，保留侧栏标题、排序、空白标记、自动恢复与子任务目录；
 * 3. 清理 `sessionPersistence.coldLogMemo` 的整日志交接缓存；
 * 4. 卸载连续空闲的普通根会话（仅 `standard` 预设、已写盘、无待处理输入、无在线下级），
 *    卸载后立即补发冷态列表摘要（`api-session/added`），避免 DSH 把 `session/disposed`
 *    转成 `api-session/removed` 后会话从侧栏消失；
 * 5. 滚动把已落盘且不在当前对话里的旧事件压缩到堆外缓冲，并给大日志解码串行化；
 * 6. 堆使用达到高水位时强制回收并告警。
 *
 * 这些行为全部只释放可重建状态，不删除会话事件、附件或用户配置。
 *
 * ## 为什么是独立组件（独立 Loader 行）
 *
 * 不用内存卸载的人可以直接停用这一行，而不影响会话查询、压缩、分享、重试、侧栏提问与
 * 梁谷；停用时控制器与所有注入效果随 `ctx.effect` 释放，定时器与状态一并清空。
 * 该组件不注册模型工具、不挂浏览器界面，也不声明任何配置字段（启用/停用这一行就是总开关）。
 *
 * ## 依赖
 *
 * | 服务 | 用途 | 缺失时 |
 * |---|---|---|
 * | `sessions` / `sessionProjectionCache` / `storageDomain` | 投影裁剪、快照释放与巡检 | 软依赖：对应步骤跳过 |
 * | `agents` + `sessionController` | 捕获句柄、空闲卸载 | 软依赖：不卸载，其余步骤照常 |
 * | `sessionPersistence` | 冷日志缓存、历史压缩、日志补读 | 软依赖：跳过相关步骤 |
 * | `sessionQuery` / `sessionData` | 查询缓存与子任务目录保护 | 软依赖：跳过 |
 * | `workspaceRegistry` | 启动时补建缺失的侧栏摘要 | 软依赖：跳过扫描 |
 *
 * 所有服务都通过 `ctx.inject` 软取，因此该组件在 headless 或未挂桌面会话控制器的部署里也
 * 能干净地激活。
 *
 * @module dsh-session-enhance/memory
 */

import { BUILD } from '../lib/build.mjs';
import {
  installMemoryHygiene,
  readLegacyMemoryHygieneEnabled,
  registerMemoryHygieneDiagnostics,
} from '../lib/memory-hygiene.mjs';

/** Cordis 插件名：与 Loader 行的 `name` 一致。 */
export const name = 'dsh-session-enhance/memory';

/** 不注册模型工具；所有服务由 `installMemoryHygiene` 用 `ctx.inject` 软取。 */
export const inject = [];

export { BUILD };

/**
 * 注册「内存卸载」组件。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @returns {void}
 */
export function apply(ctx) {
  // 2.2.1：旧主行配置 `memoryHygiene: false` 通过共享兼容桥继续禁用巡检（并提示迁移到本组件行）。
  const diagnostics = installMemoryHygiene(ctx, {
    logger: ctx.logger,
    readEnabled: () => readLegacyMemoryHygieneEnabled(),
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => registerMemoryHygieneDiagnostics(diagnostics.diagnostics),
      'dsh-session-enhance: memory hygiene diagnostics',
    );
  }
  ctx.logger?.info?.(`dsh-session-enhance/memory: ready (build=${BUILD})`);
}
