/**
 * 宿主内存卫生（`lib/memory-hygiene.mjs`）的行为测试。
 *
 * 覆盖三态：正常清理（裁剪非存活投影记录/超期冷日志缓存、换掉 onClosed 闭包）、
 * 堆高水位（强制 GC/临界清空）、关闭与依赖缺失（no-op、不抛错）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  breakDomainSnapshotRetention,
  createMemoryHygieneController,
  domainRetentionSupported,
  installMemoryHygiene,
  readActiveMemoryHygieneDiagnostics,
  readLegacyMemoryHygieneEnabled,
  registerLegacyMemoryHygieneSwitch,
  registerMemoryHygieneDiagnostics,
  selectColdLogDeletes,
  selectColdProjectionKeys,
} from '../lib/memory-hygiene.mjs';
import { createContextHandler } from '../lib/context/host.mjs';

function makeFakeTable(initial) {
  const records = new Map(initial.map(key => [key, {
    identity: { createdAt: 1 }, rows: { title: { val: key }, timeline: { val: [] } },
  }]));
  return {
    get size() { return records.size; },
    keys: () => records.keys(),
    get: key => records.get(key),
    async update(key, fn) {
      records.set(key, fn(records.get(key)));
      return records.get(key);
    },
  };
}

/**
 * 模拟 storageDomain 设施与两个带 onClosed 闭包的域。
 *
 * @returns {{ facility: any, contexts: any[] }} 设施与域。
 */
function makeFakeFacility() {
  const facility = { domains: new Map(), reserved: new Set(['alpha', 'beta']) };
  const contexts = [];
  for (const name of ['alpha', 'beta']) {
    const context = { big: name.repeat(1024) };
    const domain = {
      onClosed: () => {
        // 故意通过闭包引用 context，模拟原实现保留 loadAll 快照。
        void context.big;
        facility.domains.delete(name);
        facility.reserved.delete(name);
      },
    };
    facility.domains.set(name, domain);
    contexts.push(context);
  }
  return { facility, contexts };
}

test('selectColdProjectionKeys 只挑出非存活会话', () => {
  assert.deepEqual(
    selectColdProjectionKeys(['live-1', 'old-1', 'live-2', 'old-2'], new Set(['live-1', 'live-2'])),
    ['old-1', 'old-2'],
  );
  assert.deepEqual(selectColdProjectionKeys([], new Set(['x'])), []);
  assert.deepEqual(selectColdProjectionKeys(['a'], []), ['a']);
});

test('selectColdLogDeletes：首次标记、宽限后删除、force 立即全删', () => {
  const first = selectColdLogDeletes(['a', 'b'], new Map(), 1000, 500);
  assert.deepEqual(first.deleteIds, []);
  assert.deepEqual([...first.nextSeen.entries()], [['a', 1000], ['b', 1000]]);

  const waiting = selectColdLogDeletes(['a', 'b', 'c'], first.nextSeen, 1200, 500);
  assert.deepEqual(waiting.deleteIds, []);
  assert.deepEqual([...waiting.nextSeen.entries()], [['a', 1000], ['b', 1000], ['c', 1200]]);

  const due = selectColdLogDeletes(['a', 'b', 'c'], waiting.nextSeen, 1500, 500);
  assert.deepEqual(due.deleteIds, ['a', 'b']);
  assert.deepEqual([...due.nextSeen.entries()], [['c', 1200]]);

  const forced = selectColdLogDeletes(['a', 'c'], due.nextSeen, 1600, 500, true);
  assert.deepEqual(forced.deleteIds, ['a', 'c']);
  assert.equal(forced.nextSeen.size, 0);
});

test('breakDomainSnapshotRetention 替换 onClosed 且保持原清理语义', () => {
  const { facility } = makeFakeFacility();
  const before = facility.domains.get('alpha').onClosed;
  const patched = breakDomainSnapshotRetention(facility);
  assert.equal(patched, 2);
  const after = facility.domains.get('alpha').onClosed;
  assert.notEqual(after, before, 'onClosed 没有被替换');
  after();
  assert.equal(facility.domains.has('alpha'), false);
  assert.equal(facility.reserved.has('alpha'), false);
  assert.equal(facility.domains.has('beta'), true);
  assert.equal(facility.reserved.has('beta'), true);

  // 形态不符时安全返回 0。
  assert.equal(breakDomainSnapshotRetention(null), 0);
  assert.equal(breakDomainSnapshotRetention({}), 0);
  assert.equal(breakDomainSnapshotRetention({ domains: new Map(), reserved: [] }), 0);
});

test('breakDomainSnapshotRetention 在 Cordis 同款 Proxy 形态下仍替换并生效', () => {
  const legacy = () => {
    throw new Error('old closure must not be called');
  };
  const target = { onClosed: legacy };
  // 模拟 Cordis：每次读取方法返回一个新的函数包装；赋值落到 raw target。
  const domainProxy = new Proxy(target, {
    get(obj, prop) {
      const value = obj[prop];
      if (typeof value !== 'function') return value;
      return function proxiedMethod(...args) {
        return value.apply(obj, args);
      };
    },
    set(obj, prop, value) {
      obj[prop] = value;
      return true;
    },
  });
  const rawFacility = { domains: new Map([['alpha', domainProxy]]), reserved: new Set(['alpha']) };
  const facilityProxy = new Proxy(rawFacility, {
    get(obj, prop) {
      const value = obj[prop];
      return typeof value === 'function' ? (...args) => value.apply(obj, args) : value;
    },
  });
  assert.equal(domainRetentionSupported(facilityProxy), true);
  assert.equal(domainRetentionSupported(null), false);
  assert.equal(breakDomainSnapshotRetention(facilityProxy), 1);
  assert.notEqual(target.onClosed, legacy, 'raw target 上的旧闭包必须被替换');
  // 经 Proxy 再读回的是新包装函数；调用应执行清理而非旧闭包。
  domainProxy.onClosed();
  assert.equal(rawFacility.domains.has('alpha'), false);
  assert.equal(rawFacility.reserved.has('alpha'), false);
});

test('控制器：启动清理投影缓存与冷日志缓存、替换域闭包', async () => {
  const liveAndOld = ['live-1', ...Array.from({ length: 60 }, (_, i) => `old-${i}`)];
  const table = makeFakeTable(liveAndOld);
  const { facility } = makeFakeFacility();
  const coldLogMemo = new Map([
    ['live-1', { events: [1, 2, 3] }],
    ['old-log', { events: [4, 5] }],
  ]);
  const info = [];
  const warns = [];
  let gcCalls = 0;
  let now = 1000;
  const controller = createMemoryHygieneController({
    getSessions: () => ({ list: () => [{ id: 'live-1' }], get: id => id === 'live-1' }),
    getProjectionCache: () => ({ table }),
    getStorageDomain: () => facility,
    getPersistence: () => ({ coldLogMemo }),
    logger: { info: (m) => info.push(m), warn: (m) => warns.push(m) },
    now: () => now,
    coldLogGraceMs: 100,
    highWaterRatio: 0.8,
    criticalWaterRatio: 0.92,
    batchSize: 25,
    yieldFn: async () => {},
    getMemoryUsage: () => ({ heapUsed: 100 * 1048576 }),
    getHeapLimit: () => 1000 * 1048576,
    runGc: () => {
      gcCalls += 1;
      return true;
    },
  });

  const first = await controller.sweep('startup');
  assert.equal(first.trimmedRecords, 60);
  assert.equal(first.lastTrimmedRecords, 60);
  assert.equal(first.patchedDomains, 2);
  assert.equal(table.size, 61);
  assert.equal([...table.keys()][0], 'live-1');
  assert.deepEqual(Object.keys(table.get('live-1').rows), ['title', 'timeline']);
  assert.deepEqual(table.get('old-1').rows, { title: { val: 'old-1' } });
  assert.equal(coldLogMemo.size, 2, '第一次只标记首次看到时间，不立刻删');
  assert.equal(first.removedColdLogs, 0);
  assert.equal(gcCalls, 1, '启动大清理后主动 GC 一次');
  assert.equal(warns.length, 0);
  assert.ok(info.some((m) => m.includes('memory hygiene startup')));
  assert.equal(facility.reserved.has('alpha'), true);

  // 下一轮不再重写已经裁剪的记录。
  const table2 = controller.snapshot();
  assert.equal(table2.sweeps, 1);
  assert.equal(table2.lastHeapUsedMb, 100);

  now = 1100;
  const second = await controller.sweep('interval');
  assert.equal(second.lastTrimmedRecords, 0);
  assert.equal(second.lastRemovedColdLogs, 2);
  assert.equal(coldLogMemo.size, 0);
  assert.equal(gcCalls, 1, '低水位且无大清理时不额外 GC');
  assert.equal(second.lastReason, 'interval');
});

test('控制器：堆高水位强制 GC，临界水位清空冷日志缓存并告警', async () => {
  const table = makeFakeTable(['live-1']);
  const { facility } = makeFakeFacility();
  const coldLogMemo = new Map([['big-log', { events: [1] }]]);
  const warns = [];
  let gcCalls = 0;
  const controller = createMemoryHygieneController({
    getSessions: () => ({ list: () => [{ id: 'live-1' }] }),
    getProjectionCache: () => ({ table }),
    getStorageDomain: () => facility,
    getPersistence: () => ({ coldLogMemo }),
    logger: { warn: (m) => warns.push(m), info: () => {} },
    now: () => 5000,
    coldLogGraceMs: 1000,
    highWaterRatio: 0.8,
    criticalWaterRatio: 0.92,
    getMemoryUsage: () => ({ heapUsed: 950 * 1048576 }),
    getHeapLimit: () => 1000 * 1048576,
    runGc: () => {
      gcCalls += 1;
      return true;
    },
  });

  const stats = await controller.sweep('interval');
  assert.equal(coldLogMemo.size, 0, '临界水位应立即清空交接缓存');
  assert.equal(stats.lastRemovedColdLogs, 1);
  assert.equal(gcCalls, 1);
  assert.equal(stats.gcRuns, 1);
  assert.equal(stats.lastHeapRatio, 0.95);
  assert.ok(warns.some((m) => m.includes('heap pressure') && m.includes('critical')));
});

test('控制器：readEnabled=false（组件停用）时完全不动作', async () => {
  const table = makeFakeTable(['live-1', 'old-1']);
  const { facility } = makeFakeFacility();
  const coldLogMemo = new Map([['old', {}]]);
  let gcCalls = 0;
  let patchedBefore = facility.domains.get('alpha').onClosed;
  const infos = [];
  const controller = createMemoryHygieneController({
    getSessions: () => ({ list: () => [{ id: 'live-1' }] }),
    getProjectionCache: () => ({ table }),
    getStorageDomain: () => facility,
    getPersistence: () => ({ coldLogMemo }),
    readEnabled: () => false,
    logger: { info: (m) => infos.push(m), warn: () => {} },
    getMemoryUsage: () => ({ heapUsed: 990 * 1048576 }),
    getHeapLimit: () => 1000 * 1048576,
    runGc: () => {
      gcCalls += 1;
      return true;
    },
  });
  const stats = await controller.sweep('startup');
  assert.equal(stats.disabled, true);
  assert.equal(table.size, 2);
  assert.equal(coldLogMemo.size, 1);
  assert.equal(gcCalls, 0);
  assert.equal(facility.domains.get('alpha').onClosed, patchedBefore);
  assert.ok(infos.some((m) => m.includes('disabled')));
});

test('控制器：服务缺失或形态异常时安全 no-op', async () => {
  const warns = [];
  const controller = createMemoryHygieneController({
    logger: { warn: (m) => warns.push(m), info: () => {} },
    getSessions: () => {
      throw new Error('sessions unavailable');
    },
    getProjectionCache: () => ({ table: { keys: () => [], deleteMany: undefined } }),
    getStorageDomain: () => ({ domains: 'bad' }),
    getPersistence: () => ({ coldLogMemo: [] }),
    getMemoryUsage: () => ({ heapUsed: 10 }),
    getHeapLimit: () => 0,
    runGc: () => false,
  });
  const stats = await controller.sweep('interval');
  assert.equal(stats.sweeps, 1);
  assert.ok(warns.some((m) => m.includes('projection cache prune failed')));
  assert.match(stats.lastWarning, /projection cache prune failed/);
  assert.ok(stats.warningCount >= 1);
});

test('控制器：storageDomain 形态不符时诊断 retentionSupported=false 且只 warn 一次', async () => {
  const warns = [];
  const controller = createMemoryHygieneController({
    getSessions: () => ({ list: () => [] }),
    getProjectionCache: () => ({ table: makeFakeTable([]) }),
    getStorageDomain: () => ({ domains: 'not-a-map', reserved: new Set() }),
    getPersistence: () => ({ coldLogMemo: new Map() }),
    logger: { warn: (m) => warns.push(m), info: () => {} },
    now: () => 10,
    getMemoryUsage: () => ({ heapUsed: 1 }),
    getHeapLimit: () => 1000,
  });
  const first = await controller.sweep('startup');
  assert.equal(first.retentionSupported, false);
  assert.equal(first.warningCount, 1);
  assert.match(first.lastWarning, /storageDomain shape unsupported/u);
  const second = await controller.sweep('interval');
  assert.equal(second.retentionSupported, false);
  assert.equal(second.warningCount, 1, '同一形态故障不重复告警');
  assert.equal(warns.filter((m) => m.includes('storageDomain shape unsupported')).length, 1);
  assert.equal(controller.snapshot().lastWarning, first.lastWarning);
});

test('installMemoryHygiene 接线：注入服务并暴露诊断', () => {
  const injected = [];
  const fakeCtx = {
    inject(deps, callback) {
      injected.push({ deps, callback });
    },
  };
  const logger = { info: () => {}, warn: () => {}, debug: () => {} };
  const result = installMemoryHygiene(fakeCtx, { readEnabled: () => true, logger });
  assert.equal(injected.length, 6);
  assert.equal(injected[5].deps[0], 'sessionQuery');
  assert.deepEqual(injected[0].deps, ['sessionPersistence']);
  assert.deepEqual(injected[1].deps, ['agents', 'sessionController']);
  assert.deepEqual(injected[2].deps, ['sessions', 'sessionProjectionCache', 'storageDomain']);
  assert.deepEqual(injected[3].deps, ['sessionController', 'sessions', 'sessionProjectionCache', 'sessionPersistence']);
  assert.deepEqual(injected[4].deps, ['workspaceRegistry', 'sessionController', 'sessionPersistence', 'sessions', 'sessionProjectionCache']);

  // 服务未就绪时诊断也能给明确结构（不是空）。
  const before = result.diagnostics();
  assert.equal(before.active, false);
  assert.match(before.reason, /not ready/);

  // 触发持久化注入 + 主注入，effect 回调执行并启动控制器。
  const coldLogMemo = new Map();
  const disposers = [];
  injected[0].callback({ sessionPersistence: { coldLogMemo }, effect: (fn) => disposers.push(fn()) });
  const table = makeFakeTable(['live-1']);
  const { facility } = makeFakeFacility();
  injected[2].callback({
    sessions: { list: () => [{ id: 'live-1' }] },
    sessionProjectionCache: { table },
    storageDomain: facility,
    effect: (fn) => disposers.push(fn()),
  });
  const after = result.diagnostics();
  assert.equal(after.active, true);
  assert.equal(after.enabled, true);
  assert.equal(after.timerActive, true);
  for (const dispose of disposers.reverse()) {
    if (typeof dispose === 'function') dispose();
  }
  assert.equal(result.diagnostics().active, false, '卸载后控制器应停止并清空');
});

test('context/diag 透出 memoryHygiene 快照；读取抛错时不拖垮诊断', async () => {
  const ctx = { get: () => undefined, logger: { info() {}, warn() {}, debug() {} } };
  const withSnapshot = createContextHandler({
    ctx,
    readMemoryHygiene: () => ({ active: true, sweeps: 3, trimmedRecords: 42 }),
  });
  const ok = await withSnapshot('diag', {});
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.memoryHygiene, { active: true, sweeps: 3, trimmedRecords: 42 });

  const broken = createContextHandler({
    ctx,
    readMemoryHygiene: () => {
      throw new Error('boom');
    },
  });
  const fallback = await broken('diag', {});
  assert.equal(fallback.ok, true);
  assert.equal('memoryHygiene' in fallback.value, false);
});

test('内存组件诊断注册：挂载期间可读，卸载后恢复 undefined；读取抛错安全降级', () => {
  assert.equal(readActiveMemoryHygieneDiagnostics(), undefined);
  const release = registerMemoryHygieneDiagnostics(() => ({ active: true, sweeps: 7 }));
  assert.deepEqual(readActiveMemoryHygieneDiagnostics(), { active: true, sweeps: 7 });
  const releaseBroken = registerMemoryHygieneDiagnostics(() => {
    throw new Error('boom');
  });
  assert.equal(readActiveMemoryHygieneDiagnostics(), undefined);
  releaseBroken();
  const releaseAgain = registerMemoryHygieneDiagnostics(() => ({ active: true, sweeps: 8 }));
  release();
  assert.deepEqual(readActiveMemoryHygieneDiagnostics(), { active: true, sweeps: 8 }, '旧释放函数不能清掉新的注册');
  releaseAgain();
  assert.equal(readActiveMemoryHygieneDiagnostics(), undefined);
});

test('旧 memoryHygiene 开关兼容桥：默认启用、false 禁用、释放/抛错回默认', () => {
  assert.equal(readLegacyMemoryHygieneEnabled(), true, '无主组件注册时默认允许巡检');
  const releaseOff = registerLegacyMemoryHygieneSwitch(() => false);
  assert.equal(readLegacyMemoryHygieneEnabled(), false, '旧配置 memoryHygiene=false 必须继续禁用巡检');
  const releaseOn = registerLegacyMemoryHygieneSwitch(() => true);
  assert.equal(readLegacyMemoryHygieneEnabled(), true);
  releaseOff();
  assert.equal(readLegacyMemoryHygieneEnabled(), true, '旧释放函数不能清掉新注册的读取器');
  const releaseBroken = registerLegacyMemoryHygieneSwitch(() => {
    throw new Error('boom');
  });
  assert.equal(readLegacyMemoryHygieneEnabled(), true, '读取抛错按启用兜底');
  releaseBroken();
  releaseOn();
  assert.equal(readLegacyMemoryHygieneEnabled(), true);
});
