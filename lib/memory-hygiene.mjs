/**
 * 宿主内存卫生：裁剪可重建缓存、解除存储域快照残留、在堆压力下回收。
 *
 * ## 背景（为什么需要它）
 *
 * DSH desktop 的 Host 是单个 Node 进程（V8 堆上限约 4.19GiB）。官方
 * `DomainFacility.open()` 把每个域的 `loadAll()` 快照（例如
 * `session_projcache` 的 3000+ 条 `{identity, rows}` 记录）交给 `DomainImpl` 时，创建的
 * `onClosed` 闭包会让 V8 把该次 `open()` 的整个词法环境（包含 `loadAll` 返回的
 * `snapshot.tables`）保留到域关闭——即使记录已从表里删除也一样。再加上
 * `sessionProjectionCache` 会把全部持久化会话的投影记录一次性读进内存，
 * 以及 `JsonlSessionPersistence.coldLogMemo` 会缓存最多 2 份完整解码日志，
 * 跨天长会话一多，堆就被撑到上限（`FATAL ERROR: ... JavaScript heap out of memory`）。
 *
 * 本模块清理派生缓存，并卸载已写盘的空闲普通会话，不删除任何会话事件、附件或用户配置：
 *
 * 1. 把 `storageDomain` 里每个域的 `onClosed` 闭包换成只捕获设施与域名的等价函数，
 *    解除其对 `loadAll` 快照的引用（域关闭时仍然从 `domains` / `reserved` 中释放名字）。
 * 2. 裁剪非存活会话的大型投影，保留侧栏标题、排序、空白标识及恢复状态。
 * 3. 清理 `sessionPersistence.coldLogMemo`：这是 observe→resume 的短时交接缓存，
 *    条目保留 graceMs 后删除，避免整份大日志长期滞留。
 * 4. 堆使用比例达到高水位时强制回收一次（`--expose-gc` + `vm` 兼容 Node 默认不暴露
 *    `global.gc` 的情况），并打可读 warn；达到临界水位时连交接缓存也清空。
 *
 * 所有步骤都做能力探测与异常隔离：服务缺失、内部字段变化或删除失败只 warn，
 * 不影响宿主与插件其它功能。
 *
 * @module dsh-session-enhance/lib/memory-hygiene
 */

import { monitorQueryCache } from './query-cache.mjs';
import { installDecodeQueue } from './decode-queue.mjs';
import { compactRecord, createLazyColdPublisher, restoreSidebar } from './sidebar-cache.mjs';
import v8 from 'node:v8';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { packHistory } from './history-packing.mjs';
import vm from 'node:vm';
import {
  createAgentHandleRegistry,
  evictIdleAgent,
  IDLE_EVICT_MS,
  IDLE_EVICTION_PRESSURE_RATIO,
  wrapAgentFactories,
} from './agent-eviction.mjs';

/** 定时巡检间隔（ms）。 */
export const MEMORY_HYGIENE_INTERVAL_MS = 10_000;
/** 冷日志交接缓存的宽限时间（ms）：覆盖 observe→resume 的短暂窗口。 */
export const COLD_LOG_GRACE_MS = 15_000;
/** 强制 GC 与告警的堆使用比例。 */
export const HIGH_WATER_RATIO = 0.68;
/** 清空交接缓存的临界堆使用比例。 */
export const CRITICAL_WATER_RATIO = 0.78;
/** 投影缓存单批检查条数：批间让出事件循环，避免长任务阻塞其它写入。 */
export const PRUNE_BATCH_SIZE = 250;

const CLEANUP_MARK = Symbol.for('dsh-session-enhance.domain-cleanup');

/**
 * 当前挂载中的「内存卸载」组件提供的诊断读取器。
 *
 * 诊断归内存组件所有；主组件只通过这里读取（未启用内存组件时返回 undefined，不伪造
 * 空快照）。同一进程内两个组件导入的是同一个模块实例，所以用模块级注册即可。
 */
let activeMemoryHygieneDiagnostics = null;

/**
 * 注册内存组件诊断读取器，返回释放函数（组件卸载时清除）。
 *
 * @param {(() => object) | null} reader - 诊断读取函数。
 * @returns {() => void} 释放函数。
 */
export function registerMemoryHygieneDiagnostics(reader) {
  activeMemoryHygieneDiagnostics = typeof reader === 'function' ? reader : null;
  return () => {
    if (activeMemoryHygieneDiagnostics === reader) activeMemoryHygieneDiagnostics = null;
  };
}

/**
 * 读取当前挂载的内存组件诊断快照；未挂载或读取失败时返回 undefined。
 *
 * @returns {object | undefined} 诊断快照。
 */
export function readActiveMemoryHygieneDiagnostics() {
  if (typeof activeMemoryHygieneDiagnostics !== 'function') return undefined;
  try {
    return activeMemoryHygieneDiagnostics();
  } catch {
    return undefined;
  }
}

/**
 * 2.2.0 前 `memoryHygiene` 是主组件「会话增强」行的配置字段；拆成独立组件后，旧 profile
 * 里给主行写的 `memoryHygiene: false` 会被 schemastery 原样保留但不再自动生效。直接忽略
 * 会让原本关闭内存卫生巡检的用户在升级后静默重新开启，因此主组件仍保留该废弃字段，并在
 * 这里注册读取器供「内存卸载」组件每次巡检前读取（兼容桥；新配置应停用组件行）。
 */
let legacyMemoryHygieneSwitchReader = null;

/**
 * 注册旧 `memoryHygiene` 开关读取器（由主组件注册），返回释放函数。
 *
 * @param {(() => boolean) | null} reader - 返回 true=允许 / false=禁用。
 * @returns {() => void} 释放函数。
 */
export function registerLegacyMemoryHygieneSwitch(reader) {
  legacyMemoryHygieneSwitchReader = typeof reader === 'function' ? reader : null;
  return () => {
    if (legacyMemoryHygieneSwitchReader === reader) legacyMemoryHygieneSwitchReader = null;
  };
}

/**
 * 读取旧 `memoryHygiene` 开关是否启用内存巡检。
 *
 * 没有注册（主组件未启用/未加载）或读取抛错时返回 true（保持组件自身开关语义）。
 *
 * @returns {boolean} true = 允许巡检；false = 被旧配置显式禁用。
 */
export function readLegacyMemoryHygieneEnabled() {
  if (typeof legacyMemoryHygieneSwitchReader !== 'function') return true;
  try {
    return legacyMemoryHygieneSwitchReader() !== false;
  } catch {
    return true;
  }
}

/**
 * 选择可以裁剪的冷会话。
 *
 * @param {Iterable<string>} keys - 投影缓存表里的会话 id 列表。
 * @param {Set<string>} liveIds - 当前存活会话 id 集合。
 * @returns {string[]} 待检查的会话 id。
 */
export function selectColdProjectionKeys(keys, liveIds) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds ?? []);
  const result = [];
  for (const key of keys) {
    if (typeof key === 'string' && !live.has(key)) result.push(key);
  }
  return result;
}

/**
 * 计算本轮应删除的冷日志缓存条目：条目首次被看到时记入 seen，保留 graceMs 后删除，
 * force 为真时立即全部删除。live 与否不影响结果——该缓存只是 observe→resume 的短时
 * 交接优化，删掉最多让下一次读取重放一次日志，不影响任何会话数据。
 *
 * @param {Iterable<string>} keys - 当前缓存里的会话 id。
 * @param {Map<string, number>} seen - 上一轮记录的首次出现时间。
 * @param {number} now - 当前时间（ms）。
 * @param {number} graceMs - 宽限时间（ms）。
 * @param {boolean} [force] - 立即删除全部条目。
 * @returns {{ deleteIds: string[], nextSeen: Map<string, number> }} 本轮删除项与下一轮 seen。
 */
export function selectColdLogDeletes(keys, seen, now, graceMs, force = false) {
  const deleteIds = [];
  const nextSeen = new Map();
  if (force) {
    for (const key of keys) {
      if (typeof key === 'string') deleteIds.push(key);
    }
    return { deleteIds, nextSeen };
  }
  for (const key of keys) {
    if (typeof key !== 'string') continue;
    const first = seen?.get?.(key);
    if (first === undefined) {
      nextSeen.set(key, now);
      continue;
    }
    if (now - first >= graceMs) deleteIds.push(key);
    else nextSeen.set(key, first);
  }
  return { deleteIds, nextSeen };
}

/**
 * 解除 `storageDomain` 各域 `onClosed` 闭包对 `loadAll` 快照的保留。
 *
 * 新闭包只捕获设施与域名，行为与原闭包等价（域关闭时从 `domains` / `reserved` 删除名字）；
 * 无法识别形态时返回 0，不抛错。
 *
 * @param {any} facility - `storageDomain` 服务实例（DomainFacility）。
 * @returns {number} 本轮替换的域数量。
 */
export function breakDomainSnapshotRetention(facility) {
  if (!domainRetentionSupported(facility)) return 0;
  const domains = facility.domains;
  const reserved = facility.reserved;
  let patched = 0;
  for (const name of [...domains.keys()]) {
    let domain;
    try {
      domain = domains.get(name);
      if (domain === null || typeof domain !== 'object') continue;
      if (typeof domain.onClosed !== 'function') continue;
      const cleanup = function cleanupDomainName() {
        domains.delete(name);
        reserved.delete(name);
      };
      try {
        Object.defineProperty(cleanup, CLEANUP_MARK, { value: true });
      } catch {
        // 函数冻结等边缘情况：没有标记也不影响功能。
      }
      domain.onClosed = cleanup;
      patched += 1;
    } catch {
      // 单个域形态不符（或只读字段）时跳过，不影响其它域。
    }
  }
  return patched;
}

/**
 * `storageDomain` 是否具有可替换 `onClosed` 的内部形态。
 *
 * 这是跨版本的能力探测：官方未来若改变 DomainFacility 字段，静默返回 0 会让
 * 「快照保留修复」悄悄失效——调用方据此把 `retentionSupported=false` 写进诊断并 warn 一次。
 *
 * @param {any} facility - `storageDomain` 服务实例。
 * @returns {boolean} 是否支持。
 */
export function domainRetentionSupported(facility) {
  return facility !== null
    && typeof facility === 'object'
    && facility.domains instanceof Map
    && facility.reserved instanceof Set;
}

/**
 * 取得冷日志缓存 Map（兼容 Cordis 代理与普通对象两种访问形态）。
 *
 * @param {any} persistence - `sessionPersistence` 服务实例。
 * @returns {Map<string, any> | undefined} `coldLogMemo`，不存在时 undefined。
 */
export function getColdLogMemo(persistence) {
  try {
    const memo = persistence?.coldLogMemo;
    return memo instanceof Map ? memo : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 创建强制 GC 的执行器：首次调用时尝试打开 `--expose-gc` 并取 `gc`，
 * 失败时保持 no-op，返回是否真的执行。
 *
 * @returns {() => boolean} GC 执行函数。
 */
export function createGcRunner() {
  let gc;
  let tried = false;
  return function runGc() {
    if (!tried) {
      tried = true;
      try {
        v8.setFlagsFromString('--expose-gc');
        const fn = vm.runInNewContext('gc');
        if (typeof fn === 'function') gc = fn;
      } catch {
        gc = undefined;
      }
    }
    if (typeof gc !== 'function') return false;
    try {
      gc();
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * 创建内存卫生控制器（可独立单测；不依赖 Cordis）。
 *
 * @param {object} [options] - 依赖与可调参数。
 * @returns {{ start: () => void, stop: () => void, sweep: (reason?: string, forceCold?: boolean) => Promise<object>, snapshot: () => object }} 控制器。
 */
export function createMemoryHygieneController(options = {}) {
  const {
    getSessions = () => undefined,
    getAgents = () => undefined,
    getHandleRegistry = () => undefined,
    getProjectionCache = () => undefined,
    getStorageDomain = () => undefined,
    getPersistence = () => undefined,
    readEnabled = () => true,
    canEvict = () => true,
    onEvicted,
    logger,
    intervalMs = MEMORY_HYGIENE_INTERVAL_MS,
    coldLogGraceMs = COLD_LOG_GRACE_MS,
    highWaterRatio = HIGH_WATER_RATIO,
    criticalWaterRatio = CRITICAL_WATER_RATIO,
    idleEvictMs = IDLE_EVICT_MS,
    idleEvictionPressureRatio = IDLE_EVICTION_PRESSURE_RATIO,
    batchSize = PRUNE_BATCH_SIZE,
    now = () => Date.now(),
    getMemoryUsage = () => process.memoryUsage(),
    getHeapLimit = () => v8.getHeapStatistics().heap_size_limit,
    runGc = createGcRunner(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    yieldFn = () => new Promise((resolve) => setImmediate(resolve)),
  } = options;

  let timer = null;
  let running = null;
  let seenCold = new Map();
  let enabledLogged = false;
  let lastLoggedWarning = '';
  let warnedRetentionUnsupported = false;
  let warnedEvictUnavailable = false;
  let stopped = false;
  const packedHistory = new WeakMap();
  const stats = {
    sweeps: 0,
    patchedDomains: 0,
    trimmedRecords: 0,
    removedColdLogs: 0,
    gcRuns: 0,
    lastReason: null,
    lastSweepAt: null,
    lastTrimmedRecords: 0,
    lastRemovedColdLogs: 0,
    lastHeapUsedMb: null,
    heapLimitMb: null,
    lastHeapRatio: null,
    lastError: null,
    retentionSupported: null,
    warningCount: 0,
    lastWarning: '',
    liveAgents: 0,
    trackedAgents: 0,
    untrackedLiveAgents: 0,
    evictedAgents: 0,
    lastEvicted: null,
    packedEvents: 0,
    packedBytes: 0,
    historyBytesBefore: 0,
  };

  function warn(message) {
    stats.warningCount += 1;
    stats.lastWarning = String(message);
    // 同一警告连续出现时不重复刷屏（15 秒一次巡检会在服务长期故障时淹掉日志）。
    if (lastLoggedWarning === message) return;
    lastLoggedWarning = message;
    try {
      logger?.warn?.(`[dsh-session-enhance] memory hygiene: ${message}`);
    } catch {
      // 日志失败不影响清理。
    }
  }

  async function doSweep(reason, forceCold) {
    const stamp = now();
    let patchedDomains = 0;
    let trimmedRecords = 0;
    let removedColdLogs = 0;
    let liveCount = 0;
    let projectedKeys = 0;
    let retentionSupported = null;
    let liveAgentsCount = 0;
    let trackedAgentsCount = 0;
    let evictedAgents = 0;
    // 提前取一次堆水位，供空闲 agent 卸载判断是否处于压力区；正式统计在第 4 步重取。
    let pressureRatio = 0;
    try {
      const earlyUsage = getMemoryUsage();
      const earlyLimit = Number(getHeapLimit());
      if (Number.isFinite(earlyLimit) && earlyLimit > 0 && earlyUsage && Number.isFinite(earlyUsage.heapUsed)) {
        pressureRatio = earlyUsage.heapUsed / earlyLimit;
      }
    } catch {
      // 压力读取失败不影响其它步骤。
    }

    // 1) 解除各域 onClosed 闭包对 loadAll 快照的保留（幂等，可覆盖后续新开的域）。
    try {
      const facility = getStorageDomain();
      if (facility !== null && facility !== undefined) {
        retentionSupported = domainRetentionSupported(facility);
        if (retentionSupported) {
          patchedDomains = breakDomainSnapshotRetention(facility);
        } else if (!warnedRetentionUnsupported) {
          warnedRetentionUnsupported = true;
          warn('storageDomain shape unsupported (domains/reserved missing); snapshot-retention cleanup inactive');
        }
      }
    } catch (error) {
      warn(`domain retention cleanup failed: ${String(error)}`);
    }

    // 2) 只裁剪非存活会话的大型投影。写入链执行时再次检查最新记录和会话状态。
    let table;
    try {
      const sessions = getSessions();
      const live = new Set();
      for (const session of sessions?.list?.() ?? []) {
        if (session && typeof session.id === 'string') live.add(session.id);
      }
      liveCount = live.size;
      table = getProjectionCache()?.table;
      if (table?.keys && table.get && table.update && typeof sessions?.get === 'function') {
        const keys = [...table.keys()];
        projectedKeys = keys.length;
        const cold = selectColdProjectionKeys(keys, live);
        for (let i = 0; i < cold.length; i++) {
          if (i && i % Math.max(1, batchSize) === 0) await yieldFn();
          if (stopped || readEnabled() === false) break;
          const key = cold[i];
          const previous = table.get(key);
          const next = compactRecord(previous);
          if (next === previous || sessions.get(key)) continue;
          const written = await table.update(key, current => {
            if (stopped || current !== previous || sessions.get(key)) return current;
            return next;
          });
          if (written === next) trimmedRecords++;
        }
      }
    } catch (error) {
      warn(`projection cache prune failed: ${String(error)}`);
    }

    // 3) 清理冷日志交接缓存（保留 grace 后删除；强制模式立即清空）。
    try {
      const memo = getColdLogMemo(getPersistence());
      if (memo instanceof Map) {
        const { deleteIds, nextSeen } = selectColdLogDeletes(
          [...memo.keys()],
          seenCold,
          stamp,
          coldLogGraceMs,
          forceCold,
        );
        for (const id of deleteIds) memo.delete(id);
        removedColdLogs = deleteIds.length;
        seenCold = nextSeen;
      } else if (seenCold.size > 0) {
        seenCold = new Map();
      }
    } catch (error) {
      warn(`cold log cache prune failed: ${String(error)}`);
    }

    // 空闲会话只走已验证的官方 dispose 和冷恢复路径。
    try {
      const agents = getAgents();
      const registry = getHandleRegistry();
      if (agents && registry) {
        const outcome = await evictIdleAgent({
          agents, sessions: getSessions(), persistence: getPersistence(), registry, stamp,
          pressure: pressureRatio >= idleEvictionPressureRatio,
          idleEvictMs, enabled: () => !stopped && readEnabled() !== false,
          canEvict: () => typeof canEvict !== 'function' || canEvict(), warn,
        });
        if (outcome?.blocked === 'cold-summary-unavailable') {
          // fail-closed：卸载会触发 session/disposed → api-session/removed，发布不了冷摘要
          // 就会出现「侧栏会话消失」；宁可这一轮不卸载，也不能静默把会话从列表里抹掉。
          if (!warnedEvictUnavailable) {
            warnedEvictUnavailable = true;
            warn('idle agent eviction disabled: cold list summary publisher unavailable');
          }
        } else if (outcome) {
          evictedAgents++;
          stats.evictedAgents++;
          stats.lastEvicted = {
            id: outcome.id,
            events: outcome.events,
            idleMs: outcome.idleMs,
            reason: outcome.reason,
            at: outcome.at,
          };
          logger?.info?.('[dsh-session-enhance] evicted idle agent ' + outcome.id + ' (' + outcome.reason + ')');
          if (typeof onEvicted === 'function') {
            try {
              await onEvicted(outcome);
            } catch (error) {
              warn('cold summary republish failed for ' + outcome.id + ': ' + error);
            }
          }
        }
        liveAgentsCount = agents.list().length;
        trackedAgentsCount = registry.size();
      }
    } catch (error) {
      warn('idle agent eviction sweep failed: ' + error);
    }

    // 滚动处理已落盘历史。上下文替换后重新检查被遮蔽的旧消息。
    let packedCount = 0;
    try {
      const persistence = getPersistence();
      if (persistence?.tracker?.writers && !stopped) {
        const sessions = getSessions();
        const candidates = [];
        for (const session of sessions.list()) {
          if (!(session.seq >= 1536) || !session.surface || session.data?.handle?.state?.primed !== undefined) continue;
          const generation = session.surface.replaceGeneration;
          const previous = packedHistory.get(session);
          const start = previous && generation === previous.generation ? previous.end : 0;
          const gap = Math.min(session.seq - 1024, session.data?.handle?.state?.cursor) - start;
          if (gap >= 256 || (gap > 0 && pressureRatio >= highWaterRatio)) {
            candidates.push({ session, start, generation, gap });
          }
        }
        candidates.sort((a, b) => b.gap - a.gap);
        for (const { session, start, generation } of candidates) {
          const packed = await packHistory(session, persistence, {
            rolling: true, start,
            enabled: () => !stopped && readEnabled() !== false && sessions.get(session.id) === session,
          });
          if (packed.complete) packedHistory.set(session, { generation, end: packed.end });
          packedCount = packed.count;
          stats.packedEvents += packed.count;
          stats.packedBytes += packed.stored;
          stats.historyBytesBefore += packed.raw;
          if (packed.count) {
            logger?.info?.('[dsh-session-enhance] packed ' + packed.count + ' historical payloads: '
              + packed.raw + ' -> ' + packed.stored + ' bytes');
            break;
          }
        }
      }
    } catch (error) {
      warn('history packing skipped: ' + error);
    }

    // 4) 堆压力检查与回收。
    let ratio = 0;
    let heapUsedMb = 0;
    let limitMb = 0;
    let gcRan = false;
    let critical = false;
    try {
      const usage = getMemoryUsage();
      const limit = Number(getHeapLimit());
      if (Number.isFinite(limit) && limit > 0 && usage && Number.isFinite(usage.heapUsed)) {
        ratio = usage.heapUsed / limit;
        heapUsedMb = Math.round((usage.heapUsed / 1048576) * 10) / 10;
        limitMb = Math.round((limit / 1048576) * 10) / 10;
        if (ratio >= highWaterRatio) {
          critical = ratio >= criticalWaterRatio;
          if (critical) {
            try {
              const memo = getColdLogMemo(getPersistence());
              if (memo instanceof Map && memo.size > 0) {
                removedColdLogs += memo.size;
                memo.clear();
                seenCold = new Map();
              }
            } catch {
              // 忽略：清理失败不影响 GC。
            }
          }
          gcRan = runGc();
          if (gcRan) stats.gcRuns += 1;
          warn(
            `heap pressure ${(ratio * 100).toFixed(1)}% (${heapUsedMb}/${limitMb} MB)${critical ? ' critical' : ''}: `
            + `trimmed ${trimmedRecords} projection record(s), ${removedColdLogs} cold log cache(s), gc=${gcRan}; `
            + `kept ${liveCount} live session cache(s)`,
          );
        } else if (trimmedRecords >= 50 || evictedAgents > 0 || packedCount > 0 || forceCold) {
          // 大扫除刚释放了可重建缓存：主动回收一次，让堆占用立刻回落。
          gcRan = runGc();
          if (gcRan) stats.gcRuns += 1;
        }
      }
    } catch (error) {
      warn(`heap pressure check failed: ${String(error)}`);
    }

    stats.sweeps += 1;
    stats.patchedDomains = patchedDomains;
    stats.trimmedRecords += trimmedRecords;
    stats.removedColdLogs += removedColdLogs;
    stats.lastReason = reason;
    stats.lastSweepAt = new Date(stamp).toISOString();
    stats.lastTrimmedRecords = trimmedRecords;
    stats.lastRemovedColdLogs = removedColdLogs;
    stats.lastHeapUsedMb = heapUsedMb;
    stats.heapLimitMb = limitMb;
    stats.lastHeapRatio = Math.round(ratio * 1000) / 1000;
    stats.retentionSupported = retentionSupported;
    stats.liveAgents = liveAgentsCount;
    stats.trackedAgents = trackedAgentsCount;
    stats.untrackedLiveAgents = Math.max(0, liveAgentsCount - trackedAgentsCount);

    if (!stopped && options.onSample && (stats.sweeps === 1 || stats.sweeps % 3 === 0 || packedCount > 0 || ratio >= highWaterRatio)) {
      try {
        await options.onSample({ ...stats });
      } catch (error) {
        warn('memory diagnostics unavailable: ' + error);
      }
    }
    if ((trimmedRecords > 0 || removedColdLogs > 0 || patchedDomains > 0) && reason === 'startup') {
      logger?.info?.(
        `[dsh-session-enhance] memory hygiene startup: patched ${patchedDomains} domain(s), trimmed ${trimmedRecords} projection record(s) `
        + `(kept ${liveCount} live, scanned ${projectedKeys}), removed ${removedColdLogs} cold log cache(s), gc=${gcRan}`,
      );
    }
    return { ...stats };
  }

  async function sweep(reason = 'interval', forceCold = false) {
    let enabled = false;
    try { options.sampleQueryCache?.(); } catch (error) { warn('query cache check failed: ' + error); }
    try {
      enabled = readEnabled() !== false;
    } catch {
      enabled = true;
    }
    if (!enabled) {
      if (!enabledLogged) {
        enabledLogged = true;
        logger?.info?.('[dsh-session-enhance] memory hygiene disabled');
      }
      return { ...stats, disabled: true };
    }
    if (running !== null) return running;
    running = doSweep(reason, forceCold)
      .catch((error) => {
        stats.lastError = String(error);
        warn(`sweep failed: ${String(error)}`);
        return { ...stats };
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  function start() {
    stopped = false;
    if (timer !== null) return;
    timer = setIntervalFn(() => {
      void sweep('interval');
    }, Math.max(1000, Number(intervalMs) || MEMORY_HYGIENE_INTERVAL_MS));
    try {
      timer?.unref?.();
    } catch {
      // 某些定时器实现不支持 unref。
    }
    void sweep('startup');
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      try {
        clearIntervalFn(timer);
      } catch {
        // ignore
      }
      timer = null;
    }
  }

  function snapshot() {
    return {
      enabled: (() => {
        try {
          return readEnabled() !== false;
        } catch {
          return true;
        }
      })(),
      running: running !== null,
      timerActive: timer !== null,
      coldLogGraceMs,
      highWaterRatio,
      criticalWaterRatio,
      idleEvictMs,
      idleEvictionPressureRatio,
      ...stats,
    };
  }

  return { start, stop, sweep, snapshot };
}

/**
 * 接入「内存卸载」组件的 Host 半：服务就绪后启动控制器，并提供可读诊断快照。
 *
 * 诊断由本模块返回；`memory/index.js` 会通过 `registerMemoryHygieneDiagnostics` 把它暴露给
 * 主组件的 `context/diag`，组件停用时自动清除。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {object} [options] - `{ readEnabled, logger }`。
 * @returns {{ diagnostics: () => object }} 诊断读取器（服务未就绪时返回 enabled=false）。
 */
export function installMemoryHygiene(ctx, options = {}) {
  const { readEnabled = () => true, logger } = options;
  let controller = null;
  let persistence = undefined;
  let agentsRef = undefined;
  let coldBridge = null;
  let queryCache;
  const queryStats = { catalogRestored: 0, catalogErrors: 0 };
  const sidebar = { sidebarChecked: 0, sidebarRestored: 0, sidebarTitles: 0,
    sidebarBlank: 0, sidebarPublished: 0, sidebarErrors: 0 };
  const handleRegistry = createAgentHandleRegistry();
  const reads = { largeDecodes: 0, sharedDecodes: 0, pendingDecodes: 0, maxPendingDecodes: 0, preReadGc: 0 };
  const runGc = createGcRunner();

  // 惰性发布器：服务可能在注册时尚未完成 [Service.init]（listState 之后才赋值），
  // 所以不在注入时一次性创建并缓存 null，而是在真正要判定/卸载时再解析。
  const cold = createLazyColdPublisher(
    () => (coldBridge === null || coldBridge.abort.signal.aborted ? null : coldBridge.scoped),
    sidebar,
    () => readEnabled() !== false,
  );

  if (ctx === null || typeof ctx !== 'object' || typeof ctx.inject !== 'function') {
    return { diagnostics: () => ({ enabled: false, reason: 'ctx.inject unavailable' }) };
  }

  // 可选依赖：冷日志缓存所在的持久化服务；没装或不可用时只跳过这一项。
  try {
    ctx.inject(['sessionPersistence'], (scoped) => {
      try {
        persistence = scoped?.sessionPersistence ?? scoped?.get?.('sessionPersistence');
      } catch {
        persistence = undefined;
      }
      if (typeof scoped?.effect === 'function') {
        scoped.effect(() => {
          let restore;
          try {
            restore = installDecodeQueue(persistence, {
              stats: reads, enabled: () => readEnabled() !== false,
              onDecoded: stored => {
                try { queryCache?.decoded(stored); } catch { queryStats.catalogErrors++; }
              },
              collect: () => {
                if (process.memoryUsage().heapUsed > v8.getHeapStatistics().heap_size_limit * 0.54 && runGc()) reads.preReadGc++;
              },
            });
          } catch { logger?.warn?.('large log decode queue unavailable'); }
          return () => restore?.();
        }, 'dsh-session-enhance: large log reads');
        scoped.effect(() => () => {
          persistence = undefined;
        }, 'dsh-session-enhance: memory hygiene persistence ref');
      }
    });
  } catch (error) {
    logger?.debug?.(`[dsh-session-enhance] memory hygiene persistence inject skipped: ${String(error)}`);
  }

  // 只跟踪可由桌面 SessionController 重新加载的会话。
  try {
    ctx.inject(['agents', 'sessionController'], (scoped) => {
      scoped.effect(() => {
        const agents = scoped.agents;
        const restore = wrapAgentFactories(agents, handleRegistry, {
          controller: scoped.sessionController?.agents, logger,
        });
        agentsRef = agents;
        return () => {
          restore();
          agentsRef = undefined;
          handleRegistry.clear();
        };
      }, 'dsh-session-enhance: agent handle capture');
    });
  } catch (error) {
    logger?.warn?.('idle agent tracking unavailable: ' + error);
  }

  try {
    ctx.inject(['sessions', 'sessionProjectionCache', 'storageDomain'], (scoped) => {
      let sessions;
      let projectionCache;
      let storageDomain;
      try {
        sessions = scoped?.sessions ?? scoped?.get?.('sessions');
        projectionCache = scoped?.sessionProjectionCache ?? scoped?.get?.('sessionProjectionCache');
        storageDomain = scoped?.storageDomain ?? scoped?.get?.('storageDomain');
      } catch (error) {
        logger?.warn?.(`[dsh-session-enhance] memory hygiene services unavailable: ${String(error)}`);
        return;
      }
      const build = () => createMemoryHygieneController({
        getSessions: () => sessions,
        getAgents: () => agentsRef,
        canEvict: () => cold.canPublish(),
        onEvicted: async (evicted) => {
          if (!evicted?.header || coldBridge === null) return false;
          return cold.publish(evicted.header, coldBridge.abort.signal);
        },
        sampleQueryCache: () => queryCache?.sample(),
        getHandleRegistry: () => handleRegistry,
        onSample: async (sample) => {
          if (process.env.NODE_TEST_CONTEXT !== undefined) return;
          // 仅保留最新一份数值快照。禁止写入会话 ID、消息、路径或错误正文。
          const dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-session-enhance');
          const values = Object.fromEntries(Object.entries(sample).filter(([, value]) => typeof value === 'number'));
          let residentPackedEvents = 0;
          for (const session of sessions.list()) {
            if (!Array.isArray(session.log)) continue;
            for (const event of session.log) {
              if (Object.getOwnPropertyDescriptor(event, 'data')?.get?.name === 'readHistory') residentPackedEvents++;
            }
          }
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, 'memory-hygiene.json'), JSON.stringify({
            at: new Date().toISOString(), pid: process.pid, ...values, ...sidebar, ...reads, ...queryStats, residentPackedEvents,
            liveSessions: sessions.list().length, liveEvents: sessions.list().reduce((sum, s) => sum + (s.seq || 0), 0),
            externalMb: Math.round(process.memoryUsage().external / 1048576),
            heapNowMb: Math.round(process.memoryUsage().heapUsed / 1048576),
          }, null, 2) + '\n');
        },
        getProjectionCache: () => projectionCache,
        getStorageDomain: () => storageDomain,
        getPersistence: () => persistence,
        readEnabled,
        logger,
      });
      const install = () => {
        if (controller === null) controller = build();
        controller.start();
      };
      if (typeof scoped?.effect === 'function') {
        scoped.effect(() => {
          install();
          return () => {
            controller?.stop();
            controller = null;
          };
        }, 'dsh-session-enhance: memory hygiene');
      } else {
        install();
      }
    });
  } catch (error) {
    logger?.warn?.(`[dsh-session-enhance] memory hygiene install failed: ${String(error)}`);
  }

  // 冷态列表摘要发布器：空闲会话被卸载（session/disposed → api-session/removed）后立即补发
  // api-session/added，侧栏会话行不会消失。缺 sessionController 冷摘要入口时保持 null，
  // 控制器据此停用空闲卸载（canEvict=false，fail-closed）。
  try {
    ctx.inject(['sessionController', 'sessions', 'sessionProjectionCache', 'sessionPersistence'], scoped => {
      scoped.effect(() => {
        const abort = new AbortController();
        const entry = { scoped, abort };
        coldBridge = entry;
        return () => {
          abort.abort();
          if (coldBridge === entry) coldBridge = null;
        };
      }, 'dsh-session-enhance: cold sidebar summary publisher');
    });
  } catch (error) {
    logger?.warn?.('cold summary publisher injection skipped: ' + error);
  }

  // 独立注入。没有桌面工作区的宿主仍可以使用内存保护。
  try {
    ctx.inject(['workspaceRegistry', 'sessionController', 'sessionPersistence', 'sessions', 'sessionProjectionCache'], scoped => {
      scoped.effect(() => {
        const abort = new AbortController();
        void restoreSidebar(scoped, sidebar, abort.signal, () => readEnabled() !== false)
          .catch(() => { if (!abort.signal.aborted) sidebar.sidebarErrors++; });
        return () => abort.abort();
      }, 'dsh-session-enhance: restore missing sidebar summaries');
    });
  } catch {
    sidebar.sidebarErrors++;
  }

  try {
    ctx.inject(['sessionQuery', 'sessionData', 'sessions', 'sessionProjectionCache', 'sessionPersistence', 'storageDomain'], scoped => {
      scoped.effect(() => {
        const monitor = monitorQueryCache(scoped, queryStats, () => readEnabled() !== false);
        queryCache = monitor;
        return () => {
          if (queryCache === monitor) queryCache = undefined;
          monitor.dispose();
        };
      }, 'dsh-session-enhance: bound prepared histories and restore child catalogs');
    });
  } catch (error) {
    logger?.warn?.('query cache monitoring unavailable: ' + error);
  }

  return {
    diagnostics: () => {
      if (controller === null) {
        return { enabled: (() => { try { return readEnabled() !== false; } catch { return true; } })(), active: false, reason: 'services not ready' };
      }
      try {
        return { active: true, ...sidebar, ...reads, ...queryStats, ...controller.snapshot() };
      } catch (error) {
        return { active: false, error: String(error) };
      }
    },
  };
}
