/**
 * 1.43.2：会话级压缩锁的检测与修复。
 *
 * 背景：官方压缩互斥是「日志标记」——未配对的 `compaction/start`（且其后没有
 * `session/end-seed`）会让该会话**永远**压不了，重启也不清除；而官方文案把这种
 * 情况和「另一处正在进行」混成一句 busy。这里钉住三点：
 * 1. 判定规则与官方一致（只看最近标记 + end-seed）；
 * 2. `repair-compaction-lock.mjs` 默认 dry-run、写前备份、写后复核；
 * 3. 客户端「压缩中」状态必须按会话隔离（静态门禁，防止退回页面级单例）。
 *
 * @module dsh-session-enhance/test/compaction-lock
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { describeCompactionLock, inspectCompactionLock } from '../lib/compact/lock.mjs'
import { buildRepairEvent, main, readEvents } from '../scripts/repair-compaction-lock.mjs'

/** 造事件序列。 */
const ev = (type, seq, data = {}) => ({ type, seq, time: 1_000 + seq, data })

test('1.43.2：未收尾的 compaction/start 判定为锁定（重启也不清除）', () => {
  const state = inspectCompactionLock([
    ev('session', 0),
    ev('turn/start', 1),
    ev('compaction/start', 2, { compactionId: 'c1', turn: 1 }),
    ev('turn/end', 3),
  ])
  assert.equal(state.locked, true)
  assert.equal(state.startSeq, 2)
  assert.match(describeCompactionLock(state), /compaction\/start seq 2/);
})

test('1.43.2：配对正常的会话未锁定；较新的 end-seed 也能解锁', () => {
  const paired = inspectCompactionLock([
    ev('compaction/start', 2),
    ev('compaction/end', 3, { error: 'x' }),
  ])
  assert.equal(paired.locked, false)

  // 先 start 未配对，但之后发生过一次 session/end-seed → 官方视为未锁。
  const reseeded = inspectCompactionLock([
    ev('compaction/start', 2),
    ev('session/end-seed', 4),
  ])
  assert.equal(reseeded.locked, false)

  assert.equal(inspectCompactionLock([]).locked, false)
});

test('1.43.2：补写事件带 compactionId/turn，且 seq 连续', () => {
  const events = [ev('session', 0), ev('compaction/start', 5, { compactionId: 'abc', turn: 7 })]
  const repair = buildRepairEvent(events, { startSeq: 5 })
  assert.equal(repair.type, 'compaction/end')
  assert.equal(repair.seq, 6)
  assert.equal(repair.data.compactionId, 'abc')
  assert.equal(repair.data.turn, 7)
  assert.match(repair.data.error, /stale compaction lock repaired/)
});

test('1.43.2：修复脚本默认 dry-run（不写文件），--apply 写入后复核通过并留备份', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-compaction-lock-'))
  // 造一份多帧 zstd 日志（每行一帧，与 DSH 的 append 格式一致）。
  const frames = [
    ev('session', 0),
    ev('compaction/start', 1, { compactionId: 'c1', turn: 1 }),
    ev('turn/end', 2),
  ].map((event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')))
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat(frames))

  // dry-run：退出码 0，文件不变。
  assert.equal(main([file]), 0)
  assert.equal(inspectCompactionLock(readEvents(file)).locked, true)

  // --apply：修复后未锁定，并留下 .bak-* 备份。
  assert.equal(main([file, '--apply']), 0)
  assert.equal(inspectCompactionLock(readEvents(file)).locked, false)
  const backups = readdirSync(dir).filter((name) => name.includes('.bak-'))
  assert.equal(backups.length, 1)
  assert.ok(existsSync(join(dir, backups[0])))
  // 原事件仍在（只追加了一条）。
  const events = readEvents(file)
  assert.equal(events.length, 4)
  assert.equal(events.at(-1).type, 'compaction/end')
});

test('1.43.2：已解锁的会话再跑修复脚本会明确说「无需修复」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-compaction-lock-ok-'))
  const frames = [ev('session', 0), ev('compaction/start', 1), ev('compaction/end', 2)].map(
    (event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')),
  )
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat(frames))
  assert.equal(main([file, '--apply']), 0)
  assert.equal(readEvents(file).length, 3, '不应追加任何事件')
});

// ---------------------------------------------------------------------------
// 客户端状态防回归门禁（1.43.2）
// ---------------------------------------------------------------------------

test('1.43.2：client.js 的「压缩中」状态必须按会话隔离（禁止页面级单例）', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 旧实现是 `const contextActionState = { busy: false, note: '' }`（页面级单例）。
  assert.equal(
    /const\s+contextActionState\s*=\s*\{/.test(source),
    false,
    '禁止页面级 contextActionState 单例（1.43.1 的 bug：一个会话压缩会让所有会话按钮置灰）',
  )
  assert.match(source, /contextActionStates\s*=\s*new Map\(\)/, '状态容器应为 Map<sessionId, state>')
  assert.match(source, /function contextActionStateFor\(sessionId\)/, '必须提供按会话取状态的函数')
  // 点击压缩时必须先捕获 sessionId，RPC 不能再用「当前激活会话」的实时值。
  assert.match(source, /const sessionId = activeContextSessionId/, '点击时必须捕获本次操作的会话 id')
  assert.match(source, /rpc\.call\(CONTEXT_RPC_CHANNEL, 'compact', \{ sessionId \}\)/, 'RPC 必须用捕获的 sessionId')
});
