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
import { execFileSync } from 'node:child_process'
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
 * ## 两个必须守住的约束（1.45.1 修复，事故现场见下）
 *
 * 1. **`seq` 必须取「已出现过的最大 seq + 1」，不能取「最后一条的 seq + 1」。**
 *    日志里的 seq 并不连续（跳号是常态），原先用 `last.seq + 1` 会和宿主并发写入的
 *    事件撞号 —— 现场（会话 `0b18153b`）：脚本补的 `compaction/end` 与宿主的
 *    `agent/inbox/spliced` 同为 seq 1327，恢复器按 seq 建索引时判日志损坏，
 *    用户看到「历史加载失败：complete frame contains a torn JSONL record」。
 *
 * 2. **必须原样带上 `compaction/start` 的 `sourceCommandId`。**
 *    v4 格式的状态机（`dsh-session-format-v3-to-v4`）要求 end 同时匹配
 *    `compactionId` 与 `sourceCommandId`，缺了就抛 `has no matching compaction/start`
 *    —— 现场（会话 `333917ef`）：补的 end 缺该字段，整份日志加载失败。
 *
 * @param {any[]} events - 现有事件。
 * @param {{ startSeq: number | null }} lock - 锁状态。
 * @returns {any} 新事件。
 */
function buildRepairEvent(events, lock) {
  let maxSeq = -1;
  for (const event of events) {
    if (typeof event?.seq === 'number' && event.seq > maxSeq) maxSeq = event.seq;
  }
  const nextSeq = maxSeq + 1;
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
      // 原样继承 start 的 command 字段：手动压缩时它是 undefined，此时也不要凭空造一个
      // （状态机比的是 `this.compaction.command !== data["sourceCommandId"]`，
      //   两边都是 undefined 才相等）。
      sourceCommandId: startEvent?.data?.sourceCommandId,
      turn: startEvent?.data?.turn ?? null,
      error: REPAIR_ERROR,
    },
  }
}

/**
 * 宿主（DeepSeek Harness）是否正在运行。
 *
 * 1.45.1：原先「宿主在跑时不要用」只是文档告诫，**没有代码强制** —— 2026-12-10
 * 就是因为在宿主运行时执行，导致补写的事件与宿主并发写入撞 seq，两份会话日志
 * 直接加载失败（`complete frame contains a torn JSONL record`）。这里补上硬拦截。
 *
 * @returns {boolean} true = 宿主进程存在。
 */
export function isHostRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    return /DeepSeek Harness\.exe/i.test(output);
  } catch {
    // 探测本身失败时按「在跑」处理 —— 宁可拒绝，也不要在不确定时去写。
    return true;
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
  const force = argv.includes('--force')
  const args = argv.filter((value, index) => {
    if (value === '--apply') return false
    if (value === '--force') return false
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

  // 1.45.1：宿主在跑时**拒绝写入**。两个写者会互相覆盖 / 撞 seq，
  // 事故代价是整份会话日志加载失败（比「压缩锁没修」严重得多）。
  if (!force && isHostRunning()) {
    console.error('❌ 拒绝写入：检测到 DeepSeek Harness 正在运行。')
    console.error('   宿主会并发 append，写入会导致 seq 撞号、日志损坏（真实事故：2026-12-10）。')
    console.error('   请完全退出 DSH 后重跑；确实要冒险可加 --force（不推荐）。')
    return 1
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
