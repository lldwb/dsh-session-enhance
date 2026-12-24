/** Keep the cold Session list usable without retaining conversation projections. */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const keep = new Set(['title', 'sessionListMetadata', 'sessionAutoResumeTurn', 'subagentCatalog']);

/** Return the same object if it is already compact. Unknown record shapes are left alone. */
export function compactRecord(record) {
  if (!record?.identity || !record.rows || typeof record.rows !== 'object') return record;
  const keys = Object.keys(record.rows);
  if (!keys.some(key => !keep.has(key))) return record;
  const rows = Object.fromEntries(keys.filter(key => keep.has(key)).map(key => [key, record.rows[key]]));
  return { identity: record.identity, rows };
}

/** Fold only the two v1 list rows, in physical seq order, without opening a Session or an Agent. */
export async function readSidebarRecord(header, file, signal) {
  const before = await stat(file);
  let seenHeader = false, seq = -1, inherited = header.isSeeded ? undefined : 0;
  let title = null, blank = true, lastPromptAt = null;
  function accept(line) {
    const event = JSON.parse(line);
    if (!seenHeader) {
      if (event.type !== 'session' || event.version !== 4 ||
          ['id', 'version', 'createdAt', 'cwd', 'isSeeded'].some(k => event[k] !== header[k])) {
        throw new Error('unexpected session header');
      }
      seenHeader = true;
      return;
    }
    if (event.seq !== ++seq || typeof event.type !== 'string' || !Number.isFinite(event.time)) {
      throw new Error('invalid event envelope');
    }
    switch (event.type) {
      case 'session/title':
        if (typeof event.data.title !== 'string' || !event.data.title) throw new Error('invalid title');
        title = event.data.title;
        break;
      case 'turn/start': blank = false; break;
      case 'user/message':
        if (event.data.source.kind === 'user') lastPromptAt = event.time;
        break;
      case 'session/end-seed':
        if (header.isSeeded && event.data.inherited === true) inherited = seq;
        break;
    }
  }
  const decode = file.endsWith('.zstd') ? [createZstdDecompress({ chunkSize: 256 * 1024 })] : [];
  await pipeline(createReadStream(file), ...decode, async source => {
    source.setEncoding('utf8');
    let pending = '';
    let deadline = performance.now() + 8;
    for await (const chunk of source) {
      let start = 0;
      for (let end; (end = chunk.indexOf('\n', start)) >= 0; start = end + 1) {
        accept(pending + chunk.slice(start, end));
        pending = '';
        if (performance.now() > deadline) {
          await yieldTurn();
          deadline = performance.now() + 8;
        }
      }
      pending += chunk.slice(start);
      if (pending.length > 32 * 1024 * 1024) throw new Error('oversize log row');
    }
    if (pending || !seenHeader || inherited === undefined) throw new Error('incomplete log');
  }, { signal });
  const after = await stat(file);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    throw new Error('log changed during scan');
  }
  const { version: formatVersion, createdAt, cwd, isSeeded } = header;
  return {
    identity: { formatVersion, createdAt, cwd, isSeeded, inheritedEventCount: inherited },
    rows: {
      title: { ver: 1, seq, val: title },
      sessionListMetadata: { ver: 1, seq, val: { blank, lastPromptAt } },
    },
  };
}

/** One serial pass per mount. Only missing workspace checkpoints need a stream. */
export async function restoreSidebar(ctx, stats, signal, enabled) {
  const { workspaceRegistry, sessionController, sessionPersistence, sessionProjectionCache, sessions } = ctx;
  const table = sessionProjectionCache?.table;
  const list = sessionController?.listState;
  if (!table?.get || !table.put || !sessions?.get || !sessionPersistence?.locate ||
      !list?.summarizeCold || !workspaceRegistry?.list) return;
  const seen = new Set();
  for (const group of workspaceRegistry.list()) {
    for (const header of group.getSessionHeaders?.() ?? []) {
      if (signal.aborted || !enabled()) return;
      const { id } = header;
      if (seen.has(id) || header.version !== 4 || !header.cwd ||
          header.origin === 'subagent' || header.origin === 'side') continue;
      seen.add(id);
      stats.sidebarChecked++;
      if (sessions.get(id) || table.get(id) !== undefined) continue;
      try {
        const location = sessionPersistence.locate(header);
        if (location?.kind !== 'jsonl' || !/session\.v4\.jsonl(?:\.zstd)?$/.test(location.path)) continue;
        const record = await readSidebarRecord(header, location.path, signal);
        if (signal.aborted || !enabled()) return;
        if (sessions.get(id) || table.get(id) !== undefined || !group.sessionIds.includes(id)) continue;
        await table.put(id, record);
        if (signal.aborted || sessions.get(id) || table.get(id) !== record) continue;
        stats.sidebarRestored++;
        const item = list.summarizeCold({ header });
        const hints = item.projections?.values;
        if (hints?.title !== record.rows.title.val ||
            hints?.sessionListMetadata?.blank !== record.rows.sessionListMetadata.val.blank) {
          throw new Error('list summary verification failed');
        }
        if (hints.title) stats.sidebarTitles++;
        if (item.blank) stats.sidebarBlank++;
        // Same list upsert as the Host. Cached hints cannot replace live sequenced values.
        ctx.emit('api-session/added', item);
        stats.sidebarPublished++;
      } catch {
        if (signal.aborted) return;
        stats.sidebarErrors++;
      }
      await yieldTurn();
    }
  }
}

/**
 * 为「被内存卸载的空闲会话」创建冷态列表摘要发布器。
 *
 * DSH 0.3.0-rc.5 的会话控制器把 `session/disposed` 直接转发成 `api-session/removed`，
 * 前端收到后会把该会话从本地摘要列表里删掉——如果卸载后不补发摘要，工作区标题还在，
 * 展开后会话行却空了（直到刷新页面才会由 Host 全量列表重新带回）。
 *
 * 这里复用与 `restoreSidebar` 相同的官方冷摘要入口（`sessionController.listState.summarizeCold`）：
 * 先确保投影缓存里有清单所需的最小记录（缺了就只读日志补齐），再发出一次
 * `api-session/added`。发布前会再次确认会话没有被用户重新打开，避免用冷摘要覆盖在线状态。
 *
 * 返回 `null` 表示当前运行时缺少可用的冷摘要入口（例如官方改了内部形态）——调用方据此
 * 停用空闲卸载，fail-closed，避免再次出现「卸载被当成删除」的侧栏故障。
 *
 * @param {any} ctx - 已注入 `sessionController` / `sessionProjectionCache` / `sessions` / `sessionPersistence` 的作用域。
 * @param {{ sidebarPublished: number }} [stats] - 累加发布计数的诊断对象。
 * @param {() => boolean} [enabled] - 组件是否仍处于启用状态。
 * @returns {((header: object, signal?: AbortSignal) => Promise<boolean>) | null} 发布器或 null。
 */
export function createColdPublisher(ctx, stats, enabled = () => true) {
  const list = ctx?.sessionController?.listState;
  if (typeof ctx?.emit !== 'function' || typeof list?.summarizeCold !== 'function'
      || typeof ctx?.sessions?.get !== 'function') return null;
  return async function publishColdSummary(header, signal) {
    const id = header?.id;
    if (typeof id !== 'string' || id === '') return false;
    if (signal?.aborted || !enabled()) return false;
    if (ctx.sessions.get(id) !== undefined) return false;
    const table = ctx.sessionProjectionCache?.table;
    const persistence = ctx.sessionPersistence;
    if (table?.get && table?.put && table.get(id) === undefined && typeof persistence?.locate === 'function') {
      try {
        const location = persistence.locate(header);
        if (location?.kind === 'jsonl' && /session\.v4\.jsonl(?:\.zstd)?$/.test(location.path ?? '')) {
          const record = await readSidebarRecord(header, location.path, signal);
          if (signal?.aborted || !enabled() || ctx.sessions.get(id) !== undefined || table.get(id) !== undefined) {
            return false;
          }
          await table.put(id, record);
        }
      } catch {
        if (signal?.aborted || !enabled()) return false;
        // 日志补读失败时仍可发布无投影的冷摘要：至少让会话留在列表里、点开时再恢复。
      }
    }
    if (signal?.aborted || !enabled() || ctx.sessions.get(id) !== undefined) return false;
    const formatStatus = typeof header.version === 'number'
      ? (header.version === 4 ? 'current' : 'migration-required')
      : undefined;
    const summary = list.summarizeCold({
      header,
      ...(formatStatus === undefined ? {} : { formatStatus }),
    });
    if (summary === null || typeof summary !== 'object' || summary.sessionId !== id) {
      throw new Error('cold summary verification failed');
    }
    // 发布是同步的：检查并发出之间没有 await，不会与重新打开的在线摘要交错。
    if (ctx.sessions.get(id) !== undefined) return false;
    ctx.emit('api-session/added', summary);
    if (stats) stats.sidebarPublished = (Number(stats.sidebarPublished) || 0) + 1;
    return true;
  };
}

/**
 * 惰性冷摘要发布器：服务可能在注入回调触发时还没完成 `[Service.init]`（例如
 * `SessionController.listState` 在构造之后才赋值），因此不能在注入时一次性创建并缓存
 * 一个 null——每次真正要判定/发布时再尝试，直到成功创建为止。
 *
 * @param {() => any} getContext - 返回已注入作用域（未就绪/已释放时返回 null）。
 * @param {{ sidebarPublished: number }} [stats] - 累加发布计数的诊断对象。
 * @param {() => boolean} [enabled] - 组件是否仍处于启用状态。
 * @returns {{ canPublish: () => boolean, publish: (header: object, signal?: AbortSignal) => Promise<boolean> }} 惰性发布器。
 */
export function createLazyColdPublisher(getContext, stats, enabled = () => true) {
  let publisher = null;
  function canPublish() {
    if (publisher !== null) return true;
    if (!enabled()) return false;
    const ctx = getContext();
    if (ctx === null || ctx === undefined) return false;
    publisher = createColdPublisher(ctx, stats, enabled);
    return publisher !== null;
  }
  return {
    canPublish,
    async publish(header, signal) {
      if (!canPublish()) return false;
      return publisher(header, signal);
    },
  };
}
