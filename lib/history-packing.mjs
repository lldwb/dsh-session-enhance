/**
 * 把已持久化且不在当前对话中的历史负载放进进程内的压缩 Buffer。
 * 不写入磁盘，不修改历史快照，不触碰活跃回合的尾部或指挥官任务状态。
 */

import * as zlib from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const serialize = (value) => Buffer.from(JSON.stringify(value));
const deserialize = (bytes) => JSON.parse(bytes.toString());
const { zstdCompressSync, zstdDecompressSync, constants } = zlib;
const types = new Set(['assistant/message', 'user/message', 'tool/result', 'request/header', 'system/message']);
const tail = 1024;
const minimum = 2048;
const compressed = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };

function frozen(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

// 独立闭包不保留源事件或会话。只在还有外部读取者时复用已解码的冻结对象。
function reader(bytes, weak) {
  return function readHistory() {
    let data = weak.deref();
    if (!data) {
      data = frozen(deserialize(zstdDecompressSync(bytes)));
      weak = new WeakRef(data);
    }
    return data;
  };
}

function pack(event) {
  const data = Object.getOwnPropertyDescriptor(event, 'data')?.value;
  if (!data || typeof data !== 'object' || !Object.isFrozen(data) || !Object.isFrozen(event)) return;
  const raw = serialize(data);
  if (raw.length < minimum || raw.length > 4 * 1024 * 1024) return;
  const packed = zstdCompressSync(raw, compressed);
  const bytes = Buffer.allocUnsafeSlow(packed.length);
  packed.copy(bytes);
  if (bytes.length > raw.length * 0.85) return;
  // 在发布前用同样的解码路径逐项核对，遇到不支持的对象保留原值。
  if (!isDeepStrictEqual(data, deserialize(zstdDecompressSync(bytes)))) return;
  const fields = Object.getOwnPropertyDescriptors(event);
  fields.data = { enumerable: true, get: reader(bytes, new WeakRef(data)) };
  const record = Object.freeze(Object.create(Object.getPrototypeOf(event), fields));
  return { record, raw: raw.length, stored: bytes.length };
}

export async function packHistory(session, persistence, options = {}) {
  const result = { count: 0, raw: 0, stored: 0 };
  const { enabled = () => true, start = 0, rolling = false } = options;
  if (typeof zstdCompressSync !== 'function' || typeof zstdDecompressSync !== 'function') return result;
  const data = session?.data;
  const log = session?.log;
  const events = data?.events;
  const handle = data?.handle;
  const valid = () => enabled() && handle?.access === 'write' && handle.closeCompletion == null
    && handle.state?.materialized === true && handle.state.primed === undefined && persistence?.tracker?.writers?.get(session.id) === handle
    && session.log === log && data.events === events && events.length === log.length && session.seq === log.length;
  if (!Array.isArray(events) || !Array.isArray(log) || Object.isFrozen(log) || Object.isFrozen(events)
      || !valid() || !Number.isSafeInteger(handle.state.cursor) || session.seq < (rolling ? 1536 : 4096)
      || !Number.isSafeInteger(session.firstLiveSeq) || !Array.isArray(session.surface?.nodes)) return result;
  const end = Math.min(handle.state.cursor, session.seq - tail, rolling ? session.seq : session.firstLiveSeq);
  if (!(end > start)) return result;
  const visible = new Set(session.surface.nodes);
  const generation = session.surface.contentGeneration;
  let deadline = performance.now() + 5;
  for (let i = start; i < end; i++) {
    if (performance.now() >= deadline) {
      await yieldTurn();
      if (!valid() || generation !== session.surface.contentGeneration) return result;
      deadline = performance.now() + 5;
    }
    const event = log[i];
    if (event?.seq !== i || event !== events[i] || visible.has(i) || !types.has(event.type)) continue;
    const packed = pack(event);
    if (!packed) continue;
    if (!Object.getOwnPropertyDescriptor(log, i)?.writable || !Object.getOwnPropertyDescriptor(events, i)?.writable) continue;
    // 两个索引同步替换，历史快照仍能读取原对象，不改变事件位置和当前 surface。
    if (data.eventsSnapshot !== undefined) {
      if (!Object.getOwnPropertyDescriptor(data, 'eventsSnapshot')?.writable) return result;
      data.eventsSnapshot = undefined;
    }
    events[i] = log[i] = packed.record;
    result.count++;
    result.raw += packed.raw;
    result.stored += packed.stored;
  }
  result.end = end;
  result.complete = true;
  return result;
}
