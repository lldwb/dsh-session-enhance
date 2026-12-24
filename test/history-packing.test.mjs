import test from 'node:test';
import assert from 'node:assert/strict';
import { packHistory } from '../lib/history-packing.mjs';
import { createMemoryHygieneController } from '../lib/memory-hygiene.mjs';

function fixture() {
  const session = { id: 's', seq: 5200, firstLiveSeq: 4000, surface: { nodes: [10], contentGeneration: 2 } };
  const handle = { access: 'write', state: { materialized: true, cursor: 5050 } };
  const log = Array.from({ length: session.seq }, (_, seq) => Object.freeze({ seq, type: 'step/end' }));
  const data = Object.freeze({ text: '多语言 🧪 data 中文 '.repeat(1000), parts: Object.freeze([true, null, 1]) });
  for (const seq of [9, 10, 100, 3999, 4000, 5000]) {
    log[seq] = Object.freeze({ type: 'tool/result', seq, data, surfaceOp: 'append' });
  }
  log[100] = Object.freeze({ ...log[100], type: 'team/task' });
  session.log = log;
  session.data = { events: [...log], handle, eventsSnapshot: Object.freeze([...log]) };
  const persistence = { tracker: { writers: new Map([['s', handle]]) } };
  return { session, persistence, handle, snapshot: session.data.eventsSnapshot };
}

test('按需压缩只处理已恢复的旧记录，跳过可见消息、任务、尾部与本次写入', async () => {
  const { session, persistence, snapshot } = fixture();
  const info = await packHistory(session, persistence);
  assert.equal(info.count, 2);
  assert.ok(info.raw > info.stored);
  assert.equal(session.data.eventsSnapshot, undefined);
  for (const index of [9, 3999]) {
    const event = session.log[index];
    assert.equal(event, session.data.events[index]);
    assert.notEqual(event, snapshot[index]);
    assert.ok(Object.isFrozen(event));
    assert.ok(Object.isFrozen(event.data.parts));
    assert.deepEqual(structuredClone(event), snapshot[index]);
  }
  for (const i of [10, 100, 4000, 5000]) assert.equal(session.log[i], snapshot[i]);
  assert.equal(JSON.stringify(session.log), JSON.stringify(snapshot));
  assert.equal((await packHistory(session, persistence)).count, 0);
});

test('无写入器、未提交、停用、不可写或加载缓存未释放时不替换记录', async () => {
  for (const change of [
    f => f.persistence.tracker.writers.clear(),
    f => { f.handle.state.cursor = 9; },
    f => { f.handle.state.primed = {}; },
    f => { f.handle.state.materialized = false; },
    f => { f.handle.closeCompletion = Promise.resolve(); },
    f => Object.freeze(f.session.log),
    f => { f.session.seq = 2000; },
    f => { f.session.firstLiveSeq = 0; },
  ]) {
    const f = fixture();
    change(f);
    assert.equal((await packHistory(f.session, f.persistence)).count, 0);
    assert.equal(f.session.data.eventsSnapshot, f.snapshot);
  }
  const f = fixture();
  assert.equal((await packHistory(f.session, f.persistence, { enabled: () => false })).count, 0);
});

test('控制器每轮处理一个大会话并报告节省量，不重复压缩', async () => {
  const { session, persistence } = fixture();
  const controller = createMemoryHygieneController({
    getSessions: () => ({ list: () => [session], get: () => session }),
    getPersistence: () => persistence,
    runGc: () => true,
  });
  const result = await controller.sweep();
  assert.equal(result.packedEvents, 3);
  assert.ok(result.historyBytesBefore > result.packedBytes);
  assert.equal((await controller.sweep()).packedEvents, 3);
});

test('滚动检查本次运行写入的历史，保留未写盘事件、上下文和最新尾部', async () => {
  const { session, persistence, snapshot, handle } = fixture();
  session.firstLiveSeq = 0;
  handle.state.cursor = 4000;
  session.surface.replaceGeneration = 0;
  const controller = createMemoryHygieneController({
    getSessions: () => ({ list: () => [session], get: () => session }),
    getPersistence: () => persistence,
    runGc: () => true,
  });
  assert.equal((await controller.sweep()).packedEvents, 2);
  assert.equal(session.log[4000], snapshot[4000]);
  assert.equal(session.log[10], snapshot[10]);
  handle.state.cursor = 5200;
  session.surface.nodes = [];
  session.surface.replaceGeneration++;
  assert.equal((await controller.sweep()).packedEvents, 4);
  assert.equal(session.log[5000], snapshot[5000]);
  assert.equal(JSON.stringify(session.log), JSON.stringify(snapshot));
});
