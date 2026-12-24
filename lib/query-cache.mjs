/** Keep large cold observations bounded without touching outstanding leases. */
export function monitorQueryCache(ctx, stats, enabled) {
  const reader = ctx.sessionQuery?._observations;
  const { sessionData, sessions, sessionPersistence: persistence, sessionProjectionCache } = ctx;
  const table = sessionProjectionCache?.table;
  const pending = new Set();
  let active = true;
  let previous;
  function restore() {
    if (previous !== undefined && reader.cacheCapacity === 1) reader.cacheCapacity = previous;
    previous = undefined;
  }
  function sample() {
    if (!active || !enabled()) return restore();
    if (!(reader?.cache instanceof Map) || typeof reader.evictPastCapacity !== 'function' ||
        !Number.isSafeInteger(reader.cacheCapacity)) return;
    if (previous === undefined && reader.cacheCapacity > 1) {
      previous = reader.cacheCapacity;
      reader.cacheCapacity = 1;
    }
    // DSH's own LRU skips leased entries and runs on every store and last release.
    reader.evictPastCapacity();
    stats.preparedCapacity = reader.cacheCapacity;
    stats.preparedEntries = reader.cache.size;
    stats.preparedEvents = 0;
    stats.preparedPinned = 0;
    for (const entry of reader.cache.values()) {
      stats.preparedEvents += entry.events?.length ?? 0;
      if (entry.refs > 0) stats.preparedPinned++;
    }
  }
  function cold(id) {
    return active && enabled() && !sessions.get(id) && persistence.tracker?.writers?.has(id) === false;
  }
  // Pass ONLY the detached checkpoint across the async boundary. Never queue the log.
  async function publish(id, revision, old, next) {
    try {
      const current = await persistence.stat(id);
      if (!cold(id) || current?.revision !== revision || current.header?.id !== id ||
          current.header.origin !== 'subagent' || !matches(next.identity, current.header)) return;
      if (old === undefined) {
        // update() rejects missing keys. Wait for a stable write chain before enqueueing put().
        const domain = ctx.storageDomain?.domains?.get('session_projcache');
        const barrier = domain?.chain;
        if (!barrier?.then || domain.table('sessions') !== table) return;
        await barrier;
        if (domain.chain !== barrier || !cold(id) || table.get(id) !== undefined) return;
        await table.put(id, next);
        stats.catalogRestored++;
        return;
      }
      if (table.get(id) !== old) return;
      const written = await table.update(id, row => row === old && cold(id) ? next : row);
      if (written === next) stats.catalogRestored++;
    } catch {
      stats.catalogErrors++;
    } finally {
      pending.delete(id);
    }
  }
  function decoded(stored) {
    const header = stored?.meta;
    const id = header?.id;
    if (header?.origin !== 'subagent' || header.version !== 4 || !id || !table?.update ||
        pending.has(id) || pending.size >= 8 || !cold(id) || stored.status !== 'current' ||
        !stored.revision || stored.eventState !== 'shared-frozen' || stored.tornTruncateTo !== undefined ||
        stored.recoveredTail?.length !== 0 || !Array.isArray(stored.events) || !Object.isFrozen(stored.events)) return;
    const old = table.get(id);
    const { inheritedEventCount, events } = stored;
    if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0 || inheritedEventCount > events.length ||
        (!header.isSeeded && inheritedEventCount !== 0)) return;
    if (old !== undefined && (!old?.rows || old.rows.subagentCatalog !== undefined ||
        !matches(old.identity, header) || old.identity.inheritedEventCount !== inheritedEventCount)) return;
    const entry = sessionData?.states?.entries?.get('subagentCatalog');
    const def = entry?.def;
    if (!(entry?.refs > 0) || def?.stateVersion !== 6 || !def.stateSchema?.safeParse) return;
    // DSH v6 consumes only subagent/catalog events. Its reducer handles inherited prefixes.
    let state = def.init(header, inheritedEventCount);
    for (const event of events) {
      if (event.type === 'subagent/catalog') state = def.apply(state, event);
    }
    const parsed = def.stateSchema.safeParse(state);
    if (!parsed.success) { stats.catalogErrors++; return; }
    const { version: formatVersion, createdAt, cwd, isSeeded } = header;
    const identity = old?.identity ?? { formatVersion, createdAt, ...(cwd === undefined ? {} : { cwd }), isSeeded, inheritedEventCount };
    const row = { ver: 6, seq: events.length - 1, val: structuredClone(parsed.data) };
    const next = { ...old, identity, rows: { ...old?.rows, subagentCatalog: row } };
    pending.add(id);
    void publish(id, stored.revision, old, next);
  }
  return { sample, decoded, dispose() { active = false; restore(); } };
}

function matches(identity, header) {
  return identity?.formatVersion === header.version && identity.createdAt === header.createdAt &&
    identity.cwd === header.cwd && identity.isSeeded === header.isSeeded;
}
