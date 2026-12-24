/** Serialize large v4 decodes only. Agents, model calls and log writes stay concurrent. */
export function installDecodeQueue(persistence, { enabled, collect, stats, onDecoded, limit = 4 * 1024 * 1024 }) {
  const key = 'decodeStoredLog';
  if (!persistence?.coldLogMemo || Object.hasOwn(persistence, key)) return () => {};
  const original = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(persistence), key)?.value;
  if (typeof original !== 'function') return () => {};
  let active = true;
  let tail = Promise.resolve();
  async function perform(receiver, args) {
    const stored = await Reflect.apply(original, receiver, args);
    try { if (active && enabled()) onDecoded?.(stored); } catch { /* optional derived cache */ }
    return stored;
  }
  async function decode(path, id, bytes, revision, signal) {
    if (!active || !enabled()) return Reflect.apply(original, this, arguments);
    if (!(bytes?.length >= limit)) return perform(this, arguments);
    const prior = tail;
    const { promise, resolve } = Promise.withResolvers();
    tail = promise;
    stats.pendingDecodes++;
    stats.maxPendingDecodes = Math.max(stats.maxPendingDecodes, stats.pendingDecodes);
    try {
      await prior;
      signal?.throwIfAborted();
      const hit = this.coldLogMemo.get(id);
      if (hit?.status === 'current' && revision !== undefined && hit.revision === revision) {
        stats.sharedDecodes++;
        return hit;
      }
      if (active && enabled()) collect();
      stats.largeDecodes++;
      return await perform(this, arguments);
    } finally {
      stats.pendingDecodes--;
      resolve();
    }
  }
  persistence[key] = decode;
  return () => {
    active = false;
    if (Object.getOwnPropertyDescriptor(persistence, key)?.value === decode) Reflect.deleteProperty(persistence, key);
  };
}
