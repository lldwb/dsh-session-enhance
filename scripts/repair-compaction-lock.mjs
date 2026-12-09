#!/usr/bin/env node
/**
 * 修复会话级「压缩锁」：给未收尾的 `compaction/start` 补一条 `compaction/end`（1.43.2）。
 *
 * ## 什么时候需要它
 *
 * 上次压缩被宿主强杀 / 重启 / 崩溃打断时，日志里会留下**未配对**的
 * `compaction/start`。官方 `assertNoActiveCompaction(session)` 看到它就判定
 * 「本会话仍有压缩进行中」，此后手动 / 自动压缩**永远**被拒（重启也不清除）——
 * 界面只显示「Compaction is unavailable because this process has an active compaction…」。
 *
 * 本次补的 `compaction/end` 带 `error`（没有 checkpoint 被提交），语义是
 * 「那次压缩已结束（失败）」，不会伪造摘要、不改变表层。
 *
 * ## 安全约束
 *
 * - **默认 dry-run**：只打印将要追加的事件；`--apply` 才写。
 * - 写前**自动备份**成 `<file>.bak-<时间戳>`；写后重读并复核「锁已解除」。
 * - 只处理「最近标记是 compaction/start 且其后无 end」的文件；其它情况直接拒绝。
 * - 宿主在跑时不要用它：DSH 会自己 append，两个写者会互相覆盖。先退出应用。
 *
 * 用法：
 *   node scripts/repair-compaction-lock.mjs <session-id | session-目录> [--apply] [--dsh-home <path>]
 */

import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { describeCompactionLock, inspectCompactionLock } from '../lib/compact/lock.mjs'

const MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])
const REPAIR_ERROR = 'stale compaction lock repaired by dsh-session-enhance (no checkpoint was committed)'

/**
 * 读取多帧 zstd 会话日志为事件数组（导出供测试复用）。
 *
 * @param {string} file - 日志文件。
 * @returns {any[]} 事件。
 */
export function readEvents(file) {
  const buf = readFileSync(file)
  const starts = []
  let idx = 0
  while (idx < buf.length) {
    const at = buf.indexOf(MAGIC, idx)
    if (at < 0) break
    starts.push(at)
    idx = at + 4
  }
  if (starts.length === 0) throw new Error(`${file}: not a multi-frame zstd session log`)
  if (starts[0] !== 0) starts.unshift(0)
  const chunks = []
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]
    const e = i + 1 < starts.length ? starts[i + 1] : buf.length
    chunks.push(zstdDecompressSync(buf.subarray(s, e)))
  }
  const events = []
  for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
    if (!line.trim()) continue
    events.push(JSON.parse(line))
  }
  return events
}

/**
 * 解析会话目录：支持传目录、传 session id、或传 zstd 文件。
 *
 * @param {string} arg - 命令行参数。
 * @param {string} home - DSH_HOME。
 * @returns {string} `session.v4.jsonl.zstd` 的绝对路径。
 */
function resolveLogFile(arg, home) {
  if (existsSync(arg)) {
    const stat = statSync(arg)
    if (stat.isFile()) return arg
    const inner = join(arg, 'session.v4.jsonl.zstd')
    if (existsSync(inner)) return inner
    throw new Error(`no session.v4.jsonl.zstd under ${arg}`)
  }
  const sessionsRoot = join(home, 'sessions')
  if (!existsSync(sessionsRoot)) throw new Error(`cannot find session "${arg}" (no ${sessionsRoot})`)
  for (const ws of readdirSync(sessionsRoot)) {
    const candidate = join(sessionsRoot, ws, arg, 'session.v4.jsonl.zstd')
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`cannot find session "${arg}" under ${sessionsRoot}`)
}

/**
 * 构造补写的 `compaction/end` 事件。
 *
 * @param {any[]} events - 现有事件。
 * @param {{ startSeq: number | null }} lock - 锁状态。
 * @returns {any} 新事件。
 */
function buildRepairEvent(events, lock) {
  const last = events[events.length - 1]
  const nextSeq = typeof last?.seq === 'number' ? last.seq + 1 : events.length
  const startSeq = lock.startSeq
  const startEvent = startSeq === null ? undefined : events.find((event) => event?.seq === startSeq)
  const compactionId = typeof startEvent?.data?.compactionId === 'string'
    ? startEvent.data.compactionId
    : `repair-${Date.now()}`
  return {
    type: 'compaction/end',
    seq: nextSeq,
    time: Date.now(),
    data: {
      compactionId,
      turn: startEvent?.data?.turn ?? null,
      error: REPAIR_ERROR,
    },
  }
}

/**
 * 主流程。
 *
 * @param {string[]} argv - 参数。
 * @returns {number} 退出码（0 成功；1 拒绝/失败）。
 */
export function main(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply')
  const args = argv.filter((value, index) => {
    if (value === '--apply') return false
    if (value === '--dsh-home') return false
    if (argv[index - 1] === '--dsh-home') return false
    return true
  })
  const homeIndex = argv.indexOf('--dsh-home')
  const home = homeIndex >= 0 && argv[homeIndex + 1] !== undefined
    ? argv[homeIndex + 1]
    : (process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  const target = args[0]
  if (target === undefined) {
    console.error('usage: node scripts/repair-compaction-lock.mjs <session-id | session-dir | log-file> [--apply] [--dsh-home <path>]')
    return 1
  }

  const file = resolveLogFile(target, home)
  const events = readEvents(file)
  const lock = inspectCompactionLock(events)
  if (!lock.locked) {
    console.log(`✅ 无需修复：${file}\n   （最近一次压缩标记是 compaction/end，或其后已有 session/end-seed）`)
    return 0
  }
  const repair = buildRepairEvent(events, lock)
  console.log(`🔒 检测到未收尾的压缩：${file}`)
  console.log(`   ${describeCompactionLock(lock)}`)
  console.log(`   将追加：${JSON.stringify(repair)}`)
  if (!apply) {
    console.log('   （dry-run：未写入。确认无误后加 --apply；写入前会自动备份，写入后复核）')
    return 0
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${file}.bak-${stamp}`
  copyFileSync(file, backup)
  appendFileSync(file, zstdCompressSync(Buffer.from(`${JSON.stringify(repair)}\n`, 'utf8')))
  const after = inspectCompactionLock(readEvents(file))
  if (after.locked) {
    console.error(`❌ 写入后复核仍为锁定状态；原文件备份在 ${backup}`)
    return 1
  }
  console.log(`✅ 已修复并复核通过；备份：${backup}`)
  console.log('   请重启（或重新打开）该会话后再压缩。')
  return 0
}

export { buildRepairEvent, resolveLogFile }

const isEntry = process.argv[1] !== undefined
  && /repair-compaction-lock\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))
if (isEntry) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
