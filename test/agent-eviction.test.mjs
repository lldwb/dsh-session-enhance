import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentHandleRegistry, wrapAgentFactories } from '../lib/agent-eviction.mjs';
import { createMemoryHygieneController } from '../lib/memory-hygiene.mjs';

function fixture(overrides = {}) {
  const id = 'session-1';
  const registry = createAgentHandleRegistry();
  const writer = { access: 'write', state: { materialized: true, cursor: 10 } };
  const session = {
    id, seq: 10, data: { handle: writer },
    header: { agentPreset: 'standard', cwd: '/home', delegationDepth: 0 },
  };
  const agent = {
    id, session, lifetimeSignal: { aborted: false }, status: 'idle',
    phase: { kind: 'idle' }, inbox: { hasPending: false },
  };
  const state = { stamp: 0, heap: 10, live: agent, disposals: 0, enabled: true, open: null, warns: [] };
  const sessions = { list: () => state.live ? [session] : [], get: () => state.live?.session, flush: async () => true };
  const agents = {
    get: () => state.live, list: () => state.live ? [state.live] : [],
    turnBoundaryOf: () => ({ openTurnStartSeq: state.open }),
  };
  const persistence = { tracker: { writers: new Map([[id, writer]]) } };
  const handle = { agent, async dispose() { state.disposals++; state.live = undefined; } };
  registry.remember(handle);
  const controller = createMemoryHygieneController({
    getAgents: () => agents, getSessions: () => sessions,
    getHandleRegistry: () => registry, getPersistence: () => persistence,
    now: () => state.stamp, getMemoryUsage: () => ({ heapUsed: state.heap }),
    getHeapLimit: () => 100, readEnabled: () => state.enabled, runGc: () => true,
    logger: { info() {}, debug() {}, warn(message) { state.warns.push(message); } },
    ...overrides,
  });
  const sweep = (t) => { state.stamp = t; return controller.sweep('interval'); };
  return { id, registry, agent, session, writer, state, sessions, handle, sweep, controller, persistence };
}

test('空闲满两分钟才回收，统计对应回收后的实际状态', async () => {
  const f = fixture();
  await f.sweep(0);
  await f.sweep(119999);
  assert.equal(f.state.disposals, 0);
  const stats = await f.sweep(120000);
  assert.equal(stats.lastEvicted.reason, 'idle');
  assert.equal(stats.liveAgents, 0);
  assert.equal(stats.trackedAgents, 0);
  assert.equal(stats.untrackedLiveAgents, 0);
  assert.equal(stats.evictedAgents, 1);
  assert.equal(stats.gcRuns, 1);
  await f.sweep(180000);
  assert.equal(f.state.disposals, 1);
});

test('高压力仍需连续两次观察，期间有新增事件时重新计时', async () => {
  const f = fixture();
  f.state.heap = 75;
  await f.sweep(0);
  f.session.seq++;
  f.writer.state.cursor++;
  await f.sweep(15000);
  assert.equal(f.state.disposals, 0);
  const stats = await f.sweep(30000);
  assert.equal(stats.lastEvicted.reason, 'pressure');
  assert.equal(stats.lastEvicted.events, 11);
});

for (const [name, change] of Object.entries({
  running: f => { f.agent.status = 'running'; },
  maintenance: f => { f.agent.phase.kind = 'maintenance'; },
  pending: f => { f.agent.inbox.hasPending = true; },
  missingInbox: f => { delete f.agent.inbox; },
  interrupted: f => { f.state.open = 0; },
  subagent: f => { f.session.header.origin = 'subagent'; },
  commander: f => { f.session.header.agentPreset = 'commander'; },
  delegated: f => { f.session.header.delegationDepth = 1; },
  child: f => { f.sessions.list = () => [f.session, { header: { parentSession: f.id } }]; },
  stale: f => { f.state.live = { ...f.agent }; },
  noWriter: f => { f.persistence.tracker.writers.clear(); },
  closing: f => { f.writer.closeCompletion = Promise.resolve(); },
  disabled: f => { f.state.enabled = false; },
  aborted: f => { f.agent.lifetimeSignal.aborted = true; },
})) {
  test('必须保留会话 / ' + name, async () => {
    const f = fixture();
    f.state.heap = 95;
    await f.sweep(0);
    change(f);
    await f.sweep(130000);
    assert.equal(f.state.disposals, 0);
  });
}

for (const [name, duringFlush] of Object.entries({
  failure: () => { throw new Error('disk unavailable'); },
  noFlush: () => false,
  unsaved: f => { f.writer.state.cursor--; },
  pending: f => { f.agent.inbox.hasPending = true; },
  event: f => { f.session.seq++; f.writer.state.cursor++; },
  replacement: f => { f.registry.remember({ ...f.handle, agent: { ...f.agent } }); },
  disabled: f => { f.state.enabled = false; },
  unloaded: f => { f.controller.stop(); },
})) {
  test('等待写盘时状态改变 / ' + name, async () => {
    const f = fixture();
    await f.sweep(0);
    f.sessions.flush = async () => duringFlush(f) ?? true;
    const stats = await f.sweep(120000);
    assert.equal(f.state.disposals, 0);
    assert.equal(f.registry.size(), 1);
    if (name === 'failure') assert.match(stats.lastWarning, /disk unavailable/);
  });
}

test('工厂保持调用者上下文，只捕获控制器句柄，关闭期间等待，卸载后还原原型', async () => {
  const f = fixture();
  f.registry.clear();
  const owner = {};
  class Agents {
    async create() { return f.handle; }
    async resume() { return f.handle; }
  }
  let reads = 0;
  class Controller {
    ctx = { fiber: owner };
    async resolve() { reads++; return 'resolved'; }
  }
  const controller = new Controller();
  const agents = new Agents();
  agents.ctx = { fiber: {} };
  const restore = wrapAgentFactories(agents, f.registry, { controller });
  assert.equal(await agents.create(), f.handle);
  assert.equal(f.registry.size(), 0);
  agents.ctx.fiber = owner;
  assert.equal(await agents.resume(), f.handle);
  assert.equal(f.registry.size(), 1);
  await f.sweep(0);
  await controller.resolve(f.id);
  await f.sweep(120000);
  assert.equal(f.state.disposals, 0);
  const gate = Promise.withResolvers();
  const began = Promise.withResolvers();
  f.handle.dispose = () => { began.resolve(); return gate.promise; };
  const sweeping = f.sweep(240000);
  await began.promise;
  const reading = controller.resolve(f.id);
  assert.equal(reads, 1);
  gate.resolve();
  await sweeping;
  assert.equal(await reading, 'resolved');
  assert.equal(reads, 2);
  restore();
  assert.equal(Object.hasOwn(agents, 'create'), false);
  assert.equal(Object.hasOwn(agents, 'resume'), false);
  assert.equal(Object.hasOwn(controller, 'resolve'), false);
});

test('卸载后把会话 header 交给 onEvicted，供冷态列表摘要重新发布', async () => {
  const observed = [];
  let f;
  f = fixture({
    onEvicted: async (evicted) => {
      observed.push({ id: evicted.id, header: evicted.header, liveAfter: f.state.live });
    },
  });
  await f.sweep(0);
  const stats = await f.sweep(120000);
  assert.equal(stats.evictedAgents, 1);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].id, f.id);
  assert.equal(observed[0].header, f.session.header);
  assert.equal(observed[0].liveAfter, undefined, '回调发生在 dispose 之后');
  assert.equal('header' in stats.lastEvicted, false, '诊断快照不携带会话 header');
});

test('顶层根会话省略 delegationDepth（可选字段缺省）时同样可以空闲卸载', async () => {
  const f = fixture();
  delete f.session.header.delegationDepth;
  await f.sweep(0);
  const stats = await f.sweep(120000);
  assert.equal(f.state.disposals, 1);
  assert.equal(stats.evictedAgents, 1);
});

test('冷摘要发布器不可用时 fail-closed：跳过卸载并只告警一次', async () => {
  const f = fixture({ canEvict: () => false });
  await f.sweep(0);
  const stats = await f.sweep(120000);
  assert.equal(f.state.disposals, 0);
  assert.equal(stats.evictedAgents, 0);
  assert.match(stats.lastWarning, /cold list summary publisher unavailable/u);
  const warns = f.state.warns.length;
  await f.sweep(240000);
  assert.equal(f.state.warns.length, warns, '同一原因不重复告警');
});

test('onEvicted 抛错只告警，不撤销已完成的卸载与统计', async () => {
  const f = fixture({
    onEvicted: async () => {
      throw new Error('emit failed');
    },
  });
  await f.sweep(0);
  const stats = await f.sweep(120000);
  assert.equal(f.state.disposals, 1);
  assert.equal(stats.evictedAgents, 1);
  assert.match(stats.lastWarning, /cold summary republish failed.*emit failed/u);
});
