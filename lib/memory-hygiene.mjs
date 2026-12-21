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
 * 本模块只做**派生缓存**的清理，不删除任何会话事件、附件或用户配置：
 *
 * 1. 把 `storageDomain` 里每个域的 `onClosed` 闭包换成只捕获设施与域名的等价函数，
 *    解除其对 `loadAll` 快照的引用（域关闭时仍然从 `domains` / `reserved` 中释放名字）。
 * 2. 删除 `sessionProjectionCache.table` 中**非存活会话**的投影缓存记录（批量删除，
 *    删的是可重建缓存；会话本体与日志不受影响）。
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

import v8 from 'node:v8';
import vm from 'node:vm';

/** 定时巡检间隔（ms）。 */
export const MEMORY_HYGIENE_INTERVAL_MS = 15_000;
/** 冷日志交接缓存的宽限时间（ms）：覆盖 observe→resume 的短暂窗口。 */
export const COLD_LOG_GRACE_MS = 15_000;
/** 强制 GC 与告警的堆使用比例。 */
export const HIGH_WATER_RATIO = 0.8;
/** 清空交接缓存的临界堆使用比例。 */
export const CRITICAL_WATER_RATIO = 0.92;
/** 投影缓存单批删除条数：批间让出事件循环，避免长任务阻塞其它写入。 */
export const DELETE_BATCH_SIZE = 250;

const CLEANUP_MARK = Symbol.for('dsh-session-enhance.domain-cleanup');

/**
 * 选择要删除的投影缓存记录：只保留当前存活会话。
 *
 * @param {Iterable<string>} keys - 投影缓存表里的会话 id 列表。
 * @param {Set<string>} liveIds - 当前存活会话 id 集合。
 * @returns {string[]} 待删除的会话 id。
 */
export function selectProjectionKeysToDelete(keys, liveIds) {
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
    getProjectionCache = () => undefined,
    getStorageDomain = () => undefined,
    getPersistence = () => undefined,
    readEnabled = () => true,
    logger,
    intervalMs = MEMORY_HYGIENE_INTERVAL_MS,
    coldLogGraceMs = COLD_LOG_GRACE_MS,
    highWaterRatio = HIGH_WATER_RATIO,
    criticalWaterRatio = CRITICAL_WATER_RATIO,
    batchSize = DELETE_BATCH_SIZE,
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
  const stats = {
    sweeps: 0,
    patchedDomains: 0,
    removedRecords: 0,
    removedColdLogs: 0,
    gcRuns: 0,
    lastReason: null,
    lastSweepAt: null,
    lastRemovedRecords: 0,
    lastRemovedColdLogs: 0,
    lastHeapUsedMb: null,
    heapLimitMb: null,
    lastHeapRatio: null,
    lastError: null,
    retentionSupported: null,
    warningCount: 0,
    lastWarning: '',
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
    let removedRecords = 0;
    let removedColdLogs = 0;
    let liveCount = 0;
    let projectedKeys = 0;
    let retentionSupported = null;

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

    // 2) 删除非存活会话的投影缓存记录。
    let table;
    try {
      const sessions = getSessions();
      const live = new Set();
      for (const session of sessions?.list?.() ?? []) {
        if (session && typeof session.id === 'string') live.add(session.id);
      }
      liveCount = live.size;
      table = getProjectionCache()?.table;
      if (table && typeof table.keys === 'function' && typeof table.deleteMany === 'function') {
        const keys = [...table.keys()];
        projectedKeys = keys.length;
        const toDelete = selectProjectionKeysToDelete(keys, live);
        for (let i = 0; i < toDelete.length; i += Math.max(1, batchSize)) {
          const batch = toDelete.slice(i, i + Math.max(1, batchSize));
          const removed = await table.deleteMany(batch);
          removedRecords += Number(removed) || 0;
          if (i + batchSize < toDelete.length) await yieldFn();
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
            + `removed ${removedRecords} projection record(s), ${removedColdLogs} cold log cache(s), gc=${gcRan}; `
            + `kept ${liveCount} live session cache(s)`,
          );
        } else if (removedRecords >= 50 || forceCold) {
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
    stats.removedRecords += removedRecords;
    stats.removedColdLogs += removedColdLogs;
    stats.lastReason = reason;
    stats.lastSweepAt = new Date(stamp).toISOString();
    stats.lastRemovedRecords = removedRecords;
    stats.lastRemovedColdLogs = removedColdLogs;
    stats.lastHeapUsedMb = heapUsedMb;
    stats.heapLimitMb = limitMb;
    stats.lastHeapRatio = Math.round(ratio * 1000) / 1000;
    stats.retentionSupported = retentionSupported;

    if ((removedRecords > 0 || removedColdLogs > 0 || patchedDomains > 0) && reason === 'startup') {
      logger?.info?.(
        `[dsh-session-enhance] memory hygiene startup: patched ${patchedDomains} domain(s), removed ${removedRecords} projection record(s) `
        + `(kept ${liveCount} live, scanned ${projectedKeys}), removed ${removedColdLogs} cold log cache(s), gc=${gcRan}`,
      );
    }
    return { ...stats };
  }

  async function sweep(reason = 'interval', forceCold = false) {
    let enabled = false;
    try {
      enabled = readEnabled() !== false;
    } catch {
      enabled = true;
    }
    if (!enabled) {
      if (!enabledLogged) {
        enabledLogged = true;
        logger?.info?.('[dsh-session-enhance] memory hygiene disabled (memoryHygiene=false)');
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
      ...stats,
    };
  }

  return { start, stop, sweep, snapshot };
}

/**
 * 接入「会话增强」Host 半：服务就绪后启动控制器，并在 `context/diag` 中提供可读快照。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @param {object} [options] - `{ readEnabled, logger }`。
 * @returns {{ diagnostics: () => object }} 诊断读取器（服务未就绪时返回 enabled=false）。
 */
export function installMemoryHygiene(ctx, options = {}) {
  const { readEnabled = () => true, logger } = options;
  let controller = null;
  let persistence = undefined;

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
        scoped.effect(() => () => {
          persistence = undefined;
        }, 'dsh-session-enhance: memory hygiene persistence ref');
      }
    });
  } catch (error) {
    logger?.debug?.(`[dsh-session-enhance] memory hygiene persistence inject skipped: ${String(error)}`);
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

  return {
    diagnostics: () => {
      if (controller === null) {
        return { enabled: (() => { try { return readEnabled() !== false; } catch { return true; } })(), active: false, reason: 'services not ready' };
      }
      try {
        return { active: true, ...controller.snapshot() };
      } catch (error) {
        return { active: false, error: String(error) };
      }
    },
  };
}
