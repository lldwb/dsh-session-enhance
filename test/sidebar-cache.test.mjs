import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
  compactRecord,
  createColdPublisher,
  createLazyColdPublisher,
  readSidebarRecord,
  restoreSidebar,
} from '../lib/sidebar-cache.mjs';
import { createMemoryHygieneController } from '../lib/memory-hygiene.mjs';

const header = { type: 'session', id: 's', createdAt: 1, version: 4, cwd: 'test', isSeeded: true };
const events = [
  ['session/title', { title: '旧' }],
  ['session/end-seed', { inherited: true }],
  ['user/message', { source: { kind: 'user' } }],
  ['turn/start', {}],
  ['user/message', { source: { kind: 'system' } }],
  ['session/title', { title: '用户改名' }],
].map(([type, data], seq) => ({ type, data, seq, time: 10 + seq }));
async function fixture(t, rows = events) {
  const dir = await mkdtemp(join(tmpdir(), 'sidebar-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.v4.jsonl.zstd');
  await writeFile(file, Buffer.concat([header, ...rows].map(e => zstdCompressSync(JSON.stringify(e) + '\n'))));
  return file;
}
test('v4 分帧日志恢复最后一次改名和用户时间，保留继承边界', async t => {
  const record = await readSidebarRecord(header, await fixture(t));
  assert.equal(record.identity.inheritedEventCount, 1);
  assert.deepEqual(record.rows.title, { ver: 1, seq: 5, val: '用户改名' });
  assert.deepEqual(record.rows.sessionListMetadata.val, { blank: false, lastPromptAt: 12 });
  assert.equal(compactRecord(record), record);
});
test('拒绝不同生命周期、缺号、缺少分叉标记的日志', async t => {
  await assert.rejects(readSidebarRecord({ ...header, createdAt: 2 }, await fixture(t)));
  await assert.rejects(readSidebarRecord(header, await fixture(t, events.slice(1))));
  await assert.rejects(readSidebarRecord(header, await fixture(t, events.slice(0, 1))));
});
test('只补冷会话一次，重检打开中的会话和更新过的缓存，通知列表', async t => {
  const path = await fixture(t);
  const entries = new Map(), published = [];
  const ctx = {
    workspaceRegistry: { list: () => [{ getSessionHeaders: () => [header], sessionIds: ['s'] }] },
    sessions: { get: () => undefined },
    sessionPersistence: { locate: () => ({ kind: 'jsonl', path }) },
    sessionProjectionCache: { table: { get: id => entries.get(id), put: (id, r) => entries.set(id, r) } },
    sessionController: { listState: { summarizeCold: () => ({ projections: {
      values: { title: '用户改名', sessionListMetadata: { blank: false } },
    } }) } },
    emit: event => published.push(event),
  };
  const stats = { sidebarChecked: 0, sidebarTitles: 0, sidebarErrors: 0, sidebarPublished: 0, sidebarRestored: 0 };
  const run = () => restoreSidebar(ctx, stats, new AbortController().signal, () => true);
  let reads = 0;
  ctx.sessions.get = () => ++reads === 2 ? {} : undefined;
  await run();
  assert.equal(entries.size, 0);
  ctx.sessions.get = () => undefined;
  ctx.sessionProjectionCache.table.get = () => ++reads === 4 ? { rows: {} } : undefined;
  await run();
  assert.equal(entries.size, 0);
  ctx.sessionProjectionCache.table.get = id => entries.get(id);
  await run();
  await run();
  assert.equal(stats.sidebarTitles, 1);
  assert.equal(stats.sidebarErrors, 0);
  assert.deepEqual(published, ['api-session/added']);
});
test('排队裁剪不会覆盖新写入的投影', async () => {
  const old = { identity: {}, rows: { timeline: {}, title: { val: 'old' } } };
  const fresh = { identity: {}, rows: { timeline: {}, title: { val: 'new' } } };
  let result;
  const table = { keys: () => ['s'], get: () => old, update: (_, fn) => (result = fn(fresh)) };
  const controller = createMemoryHygieneController({
    getProjectionCache: () => ({ table }), getSessions: () => ({ list: () => [], get: () => undefined }),
  });
  await controller.sweep();
  assert.equal(result, fresh);
});

test('createColdPublisher：已有投影记录时直接补发 api-session/added，在线会话不覆盖', async () => {
  const target = { type: 'session', id: 's', createdAt: 1, version: 4, cwd: 'test', isSeeded: true };
  const calls = [];
  let live = undefined;
  const entries = new Map([['s', { identity: {}, rows: { title: { val: '旧' } } }]]);
  const ctx = {
    sessions: { get: () => live },
    sessionProjectionCache: { table: { get: id => entries.get(id), put: (id, record) => entries.set(id, record) } },
    sessionController: {
      listState: {
        summarizeCold: (record) => {
          calls.push(record);
          return { sessionId: record.header.id, agentAvailable: false, running: false };
        },
      },
    },
    emit: (event, payload) => calls.push({ event, payload }),
  };
  const stats = { sidebarPublished: 0 };
  const publish = createColdPublisher(ctx, stats);
  assert.equal(await publish(target), true);
  assert.equal(calls[0].header, target);
  assert.equal(calls[0].formatStatus, 'current');
  assert.equal(calls[1].event, 'api-session/added');
  assert.deepEqual(calls[1].payload, { sessionId: 's', agentAvailable: false, running: false });
  assert.equal(stats.sidebarPublished, 1);

  live = {};
  assert.equal(await publish(target), false);
  assert.equal(stats.sidebarPublished, 1, '会话已重新打开时不发冷摘要');
});

test('createColdPublisher：缺投影记录时只读日志补建，再发布冷摘要', async (t) => {
  const path = await fixture(t);
  const entries = new Map();
  let summarized;
  const published = [];
  const ctx = {
    sessions: { get: () => undefined },
    sessionProjectionCache: {
      table: {
        get: id => entries.get(id),
        put: async (id, record) => {
          entries.set(id, record);
        },
      },
    },
    sessionPersistence: { locate: () => ({ kind: 'jsonl', path }) },
    sessionController: {
      listState: {
        summarizeCold: (record) => {
          summarized = record;
          return { sessionId: record.header.id, agentAvailable: false, running: false };
        },
      },
    },
    emit: (event, payload) => published.push({ event, payload }),
  };
  const stats = { sidebarPublished: 0 };
  const publish = createColdPublisher(ctx, stats);
  assert.equal(await publish(header), true);
  assert.equal(summarized.header, header);
  assert.equal(summarized.formatStatus, 'current');
  const record = entries.get('s');
  assert.equal(record.rows.title.val, '用户改名');
  assert.equal(record.rows.sessionListMetadata.val.blank, false);
  assert.equal(record.rows.subagentCatalog, undefined);
  assert.deepEqual(published.map(item => item.event), ['api-session/added']);
  assert.equal(stats.sidebarPublished, 1);
});

test('createColdPublisher：缺冷摘要入口返回 null，发布异常抛出，摘要不匹配拒绝', async () => {
  assert.equal(createColdPublisher({}, {}), null);
  assert.equal(
    createColdPublisher({ sessions: { get() {} }, sessionController: { listState: { summarizeCold() {} } } }, {}),
    null,
  );
  const publish = createColdPublisher({
    emit() {},
    sessions: { get: () => undefined },
    sessionController: { listState: { summarizeCold: () => ({ sessionId: 'other' }) } },
  }, {});
  await assert.rejects(() => publish({ id: 's', version: 4 }), /cold summary verification failed/u);
});

test('createLazyColdPublisher：注入时 listState 未就绪不缓存 null，初始化完成后可补发', async () => {
  const emitted = [];
  const scope = {
    sessions: { get: () => undefined },
    sessionController: {},
    emit: (event, payload) => emitted.push({ event, payload }),
  };
  const stats = { sidebarPublished: 0 };
  const lazy = createLazyColdPublisher(() => scope, stats);
  // 模拟 SessionController 还在 [Service.init]：构造完成但 listState 尚未赋值。
  assert.equal(lazy.canPublish(), false);
  assert.equal(await lazy.publish({ id: 's', version: 4 }), false);
  scope.sessionController.listState = {
    summarizeCold: record => ({ sessionId: record.header.id, agentAvailable: false, running: false }),
  };
  assert.equal(lazy.canPublish(), true);
  assert.equal(await lazy.publish({ id: 's', version: 4 }), true);
  assert.deepEqual(emitted.map(item => item.event), ['api-session/added']);
  assert.equal(stats.sidebarPublished, 1);
  // getContext 返回 null（组件卸载/中止）时不再发布。
  const none = createLazyColdPublisher(() => null, stats);
  assert.equal(none.canPublish(), false);
  assert.equal(await none.publish({ id: 's', version: 4 }), false);
});
