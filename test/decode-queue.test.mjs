import test from 'node:test';
import assert from 'node:assert/strict';
import { installDecodeQueue } from '../lib/decode-queue.mjs';

test('大日志串行解码，同一版本只读一次，失败和取消不会卡住后续读取', async () => {
  let busy = 0, max = 0;
  class Store {
    coldLogMemo = new Map();
    async decodeStoredLog(path, id, bytes, revision) {
      busy++;
      max = Math.max(max, busy);
      await new Promise(resolve => setImmediate(resolve));
      busy--;
      if (id === 'bad') throw Error('bad');
      const result = { revision, status: 'current' };
      this.coldLogMemo.set(id, result);
      return result;
    }
  }
  const store = new Store();
  const stats = { pendingDecodes: 0, maxPendingDecodes: 0, sharedDecodes: 0, largeDecodes: 0 };
  const restore = installDecodeQueue(store, { enabled: () => true, collect: () => {}, stats, limit: 1 });
  const read = (id, rev, signal) => store.decodeStoredLog('', id, Buffer.alloc(2), rev, signal);
  const [a,b,,,c] = await Promise.all([read('a',1), read('a',1), assert.rejects(read('bad',1)),
    assert.rejects(read('c',2,AbortSignal.abort())), read('a',2)]);
  assert.equal(max, 1);
  assert.equal(a,b);
  assert.notEqual(c,a);
  assert.equal(stats.pendingDecodes,0);
  assert.equal(stats.sharedDecodes,1);
  restore();
  assert.equal(store.decodeStoredLog,Store.prototype.decodeStoredLog);
});
