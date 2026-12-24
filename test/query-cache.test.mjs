import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { monitorQueryCache } from '../lib/query-cache.mjs';
import { compactRecord } from '../lib/sidebar-cache.mjs';

function fixture() {
  const id = 'child';
  const header = { id, origin: 'subagent', version: 4, createdAt: 1, cwd: 'dir', isSeeded: true };
  const identity = { formatVersion: 4, createdAt: 1, cwd: 'dir', isSeeded: true, inheritedEventCount: 1 };
  const stored = { meta: header, status: 'current', revision: 'r1', recoveredTail: [], inheritedEventCount: 1,
    eventState: 'shared-frozen', events: Object.freeze([{ seq: 0, type: 'subagent/catalog' },
      { seq: 1, type: 'subagent/catalog' }, { seq: 2, type: 'other' }]) };
  const def = { stateVersion: 6, init: (_, cut) => ({ cut, own: [] }),
    apply: (state, e) => { if (e.seq >= state.cut) state.own.push(e.seq); return state; },
    stateSchema: { safeParse: data => ({ success: true, data }) } };
  const records = new Map();
  const table = { get: key => records.get(key), put: async (k,v) => records.set(k,v),
    async update(k, fn) { assert.ok(records.has(k)); const v = fn(records.get(k)); records.set(k,v); return v; } };
  const domain = { table: () => table, chain: Promise.resolve() };
  const reader = { cacheCapacity: 5, cache: new Map(), evictPastCapacity() {
    for (const [k,v] of this.cache) if (this.cache.size > this.cacheCapacity && !v.refs) this.cache.delete(k);
  } };
  const stats = { catalogRestored: 0, catalogErrors: 0 };
  const ctx = { sessions: new Map(), storageDomain: { domains: new Map([['session_projcache', domain]]) },
    sessionProjectionCache: { table }, sessionQuery: { _observations: reader },
    sessionPersistence: { tracker: { writers: new Map() }, stat: async () => ({ header, revision: 'r1' }) },
    sessionData: { states: { entries: new Map([['subagentCatalog', { refs: 1, def }]]) } } };
  const config = { enabled: true };
  const monitor = monitorQueryCache(ctx, stats, () => config.enabled);
  return { ctx, domain, monitor, config, stats, reader, records, stored, identity, id, def };
}

test('查询缓存尊重租约，禁用和卸载时恢复容量，保留更严格的用户设置', () => {
  const { reader, monitor, stats, config } = fixture();
  for (let i = 0; i < 5; i++) reader.cache.set(i, { refs: i < 2 ? 1 : 0, events: [1,2] });
  monitor.sample();
  assert.equal(reader.cacheCapacity, 1);
  assert.deepEqual([...reader.cache.keys()], [0,1]);
  assert.equal(stats.preparedEvents, 4);
  assert.equal(stats.preparedPinned, 2);
  config.enabled = false; monitor.sample(); assert.equal(reader.cacheCapacity, 5);
  config.enabled = true; monitor.sample(); monitor.dispose(); assert.equal(reader.cacheCapacity, 5);
  const other = fixture(); other.reader.cacheCapacity = 0; other.monitor.sample(); assert.equal(other.reader.cacheCapacity, 0);
});

test('只从完整日志补建目录，忽略继承目录，保留原名与已有元数据', async () => {
  for (const existing of [false, true]) {
    const { id, monitor, stored, records, identity, stats } = fixture();
    const title = { val: '原名', seq: 2, ver: 1 };
    if (existing) records.set(id, { identity, rows: { title, big: {} } });
    monitor.decoded(stored); monitor.decoded(stored); await tick();
    const record = compactRecord(records.get(id));
    assert.deepEqual(record.identity, identity);
    assert.deepEqual(record.rows.subagentCatalog, { seq: 2, ver: 6, val: { cut: 1, own: [1] } });
    assert.equal(record.rows.title, existing ? title : undefined);
    assert.equal(record.rows.big, undefined);
    monitor.decoded(stored); await tick(); assert.equal(stats.catalogRestored, 1);
  }
});

test('写入竞争、版本不符、恢复中、日志截断和插件卸载均不写缓存', async () => {
  for (const change of [f => f.monitor.dispose(), f => f.ctx.sessions.set(f.id, {}),
    f => f.ctx.sessionPersistence.tracker.writers.set(f.id, {}), f => f.records.set(f.id, { newer: true }),
    f => { f.config.enabled = false; }]) {
    const f = fixture(); f.monitor.decoded(f.stored); change(f); await tick();
    assert.equal(f.stats.catalogRestored, 0); assert.equal(f.records.get(f.id)?.rows, undefined);
  }
  for (const change of [f => { f.stored.revision = 'older'; }, f => { f.stored.tornTruncateTo = 1; },
    f => { f.stored.meta.origin = 'standard'; }, f => { f.def.stateVersion++; }, f => { f.stored.recoveredTail.push({}); },
    f => f.records.set(f.id, { identity: { ...f.identity, createdAt: 3 }, rows: {} })]) {
    const f = fixture(); change(f); f.monitor.decoded(f.stored); await tick(); assert.equal(f.stats.catalogRestored, 0);
  }
});
