/**
 * 只卸载由 SessionController 管理、可以从 JSONL 恢复的普通会话。
 * 运行时内部字段有变化时跳过，不尝试修补日志或取消回合。
 */
export const IDLE_EVICT_MS = 120_000;
export const IDLE_EVICTION_PRESSURE_RATIO = 0.7;

export function createAgentHandleRegistry() {
  const entries = new Map();
  return {
    remember(handle) {
      const agent = handle?.agent;
      if (!agent?.id || typeof handle.dispose !== 'function') return false;
      entries.set(agent.id, {
        id: agent.id, agent, dispose: () => handle.dispose(),
        idleSince: null, seq: null, closing: null,
      });
      return true;
    },
    forget(entry) {
      if (entries.get(entry.id) === entry) entries.delete(entry.id);
    },
    get: (id) => entries.get(id),
    snapshot: () => [...entries.values()],
    size: () => entries.size,
    clear: () => entries.clear(),
  };
}

// Cordis 读取方法时会绑定访问者的上下文。使用原型上的原始方法和实际调用者，
// 避免把新 Agent 的生命周期错误绑定到会话增强插件。已有第三方包装时不覆盖。
export function wrapAgentFactories(agents, registry, { controller, logger } = {}) {
  let active = true;
  const undo = [];
  function install(target, key, wrap) {
    const original = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), key)?.value;
    if (typeof original !== 'function' || Object.hasOwn(target, key)) {
      throw new Error('unsupported or already wrapped: ' + key);
    }
    const wrapper = wrap(original);
    target[key] = wrapper;
    undo.push(() => {
      if (Object.getOwnPropertyDescriptor(target, key)?.value === wrapper) Reflect.deleteProperty(target, key);
    });
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== wrapper) throw new Error('cannot wrap ' + key);
  }
  function restore() {
    active = false;
    for (const remove of undo.splice(0).reverse()) {
      try { remove(); } catch (error) { logger?.warn?.('agent hook cleanup failed: ' + error); }
    }
  }
  try {
    const owner = controller?.ctx?.fiber;
    if (!owner) throw new Error('session controller unavailable');
    // 访问期间重置空闲计时。若旧写入器正在关闭，等它释放后再走官方冷恢复。
    install(controller, 'resolve', (original) => async function resolve(id, ...args) {
      const entry = registry.get(id);
      if (entry) {
        entry.idleSince = null;
        if (entry.closing) await entry.closing;
      }
      return Reflect.apply(original, this, [id, ...args]);
    });
    for (const key of ['create', 'resume']) {
      install(agents, key, (original) => function capture(...args) {
        const result = Reflect.apply(original, this, args);
        if (!active || this.ctx?.fiber !== owner) return result;
        return result.then((handle) => {
          try {
            if (active && handle?.agent?.session?.header?.agentPreset === 'standard') registry.remember(handle);
          } catch (error) { logger?.warn?.('agent handle capture failed: ' + error); }
          return handle;
        });
      });
    }
  } catch (error) {
    restore();
    logger?.warn?.('idle agent eviction unavailable: ' + error);
  }
  return restore;
}

function idle(entry, agents, sessions, persistence) {
  const { id, agent } = entry;
  const session = agent.session;
  const header = session?.header;
  const writer = session?.data?.handle;
  // 维护阶段也可能报告 status=idle。子代理、指挥官及其下级由各自的 owner 管理。
  return agents.get(id) === agent && sessions.get(id) === session
    && header?.agentPreset === 'standard' && header.cwd && header.origin == null
    && header.parentSession == null
    // 顶层根会话的 delegationDepth 常见是省略（可选字段），只有显式 >0 才代表被委派。
    && (header.delegationDepth === undefined || header.delegationDepth === 0)
    && agent.lifetimeSignal?.aborted === false && agent.status === 'idle'
    && agent.phase?.kind === 'idle' && agent.inbox?.hasPending === false
    && agents.turnBoundaryOf(session)?.openTurnStartSeq === null
    && Number.isSafeInteger(session.seq) && session.seq > 0
    && writer?.access === 'write' && writer.closeCompletion == null
    && persistence?.tracker?.writers?.get(id) === writer
    && !sessions.list().some((child) => child.header?.parentSession === id);
}

/**
 * 一次最多回收一个，释放前重新验证会话对象、空闲期和实际写盘位置。
 *
 * 返回值带上已卸载会话的 `header`，供调用方在 `dispose()` 之后重新发布冷态列表摘要
 * （`session/disposed` 会被 DSH 的会话控制器转发成 `api-session/removed`；见
 * `lib/sidebar-cache.mjs` 的 `createColdPublisher`）。
 */
export async function evictIdleAgent({ agents, sessions, persistence, registry, stamp, pressure, idleEvictMs, enabled, canEvict = () => true, warn }) {
  const candidates = [];
  for (const entry of registry.snapshot()) {
    if (agents.get(entry.id) !== entry.agent) {
      registry.forget(entry);
      continue;
    }
    if (entry.closing || !idle(entry, agents, sessions, persistence)) {
      entry.idleSince = null;
      continue;
    }
    const seq = entry.agent.session.seq;
    if (entry.idleSince === null || entry.seq !== seq) {
      entry.idleSince = stamp;
      entry.seq = seq;
    } else if (pressure || stamp - entry.idleSince >= idleEvictMs) {
      candidates.push(entry);
    }
  }
  const entry = candidates.sort((a, b) => b.seq - a.seq)[0];
  if (!entry || !enabled()) return null;
  // fail-closed：卸载后补发不了冷态列表摘要时宁可保留内存里的会话，也不能让它从侧栏消失。
  if (!canEvict()) return { blocked: 'cold-summary-unavailable' };
  const { id, agent, seq, idleSince } = entry;
  try {
    const session = agent.session;
    const header = session.header;
    // 仅用 sessions.flush；对已发布的 session 调 data.flush 会重复写入。
    const flushed = await sessions.flush(session);
    if (flushed !== true || !enabled() || registry.get(id) !== entry
        || entry.idleSince !== idleSince || session.seq !== seq
        || !idle(entry, agents, sessions, persistence)
        || session.data.handle.state?.materialized !== true
        || session.data.handle.state.cursor !== seq) {
      entry.idleSince = null;
      return null;
    }
    const gate = Promise.withResolvers();
    entry.closing = gate.promise;
    try {
      await entry.dispose();
    } finally {
      registry.forget(entry);
      gate.resolve();
    }
    return {
      id,
      events: seq,
      idleMs: stamp - idleSince,
      reason: pressure ? 'pressure' : 'idle',
      at: new Date(stamp).toISOString(),
      header,
    };
  } catch (error) {
    entry.idleSince = null;
    warn('idle agent eviction failed for ' + id + ': ' + error);
    return null;
  }
}
