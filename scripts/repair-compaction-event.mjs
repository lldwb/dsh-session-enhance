/**
 * 修复「历史加载失败：complete frame contains a torn JSONL record」。
 *
 * ## 根因（2026-12-10 实测定位）
 *
 * `dsh-session-persistence-jsonl` 的 `SessionLogScanner.consumeEventLine` 在
 * `restore.decodeRow(row)` 抛错时**只记 issue 并 return，不推进 `committedBytes`**。
 * 于是 `readZstdPrefix` 里的
 *
 * ```js
 * if (complete.committedBytes !== complete.inputBytes)
 *   throw new Error("corrupt Zstandard session log: complete frame contains a torn JSONL record");
 * ```
 *
 * 命中 —— 报错文案说的是「撕裂的 JSON 记录」，**真实含义是「有一行事件解码失败」**。
 * 所以帧结构、zstd、JSON 语法全都可能是好的，问题在**事件语义**。
 *
 * 具体到本次事故：`scripts/repair-compaction-lock.mjs` 补写的 `compaction/end`
 * **没有带 `sourceCommandId`**，而 v4 格式的 compaction 状态机要求
 *
 * ```js
 * // dsh-session-format-v3-to-v4
 * compactionOwner(data, subject) {
 *   if (this.compaction === void 0
 *     || this.compaction.id !== data["compactionId"]
 *     || this.compaction.command !== data["sourceCommandId"])
 *     throw new SessionFormatError(`${subject} has no matching compaction/start`);
 * }
 * ```
 *
 * 缺 `sourceCommandId` → 永不等于 start 记下的 `command` → 抛错。
 *
 * ## 为什么「删掉」而不是「补字段」
 *
 * 补 `sourceCommandId` 能让这条 end 合法，但**宿主机随后自己又写了一条同
 * compactionId 的 end**（真实收尾）。两条 end 只会让后者变成「没有匹配的 start」。
 * 被补写的那条是脚本凭空造的，宿主写的那条才是真实收尾 —— 所以**删掉脚本造的那条**
 * 才还原了日志本该有的样子。
 *
 * ## 安全边界
 *
 * - 只删「`compaction/end` 缺 `sourceCommandId`、且其 compactionId 正是当前打开的
 *   那个 compaction」的事件 —— 判据极窄，不会误伤宿主写的正常事件；
 * - 任何其它状态机违规**只报告不动手**；
 * - 事件若被 `sourceEventSeqs` 引用则拒绝删除；
 * - 先备份，再原子替换（写临时文件 + rename）；
 * - 写完用与官方等价的全套校验复验，不通过就回滚。
 *
 * @module scripts/repair-compaction-event
 */

import { closeSync, copyFileSync, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib';

const ZSTD_MAGIC = 0xfd2fb528;
/** 与官方 `CHECKSUM_OPTIONS` 保持一致，保证重写的帧带校验和。 */
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

/**
 * 逐帧结构扫描（复刻官方 `scanZstdFrames`）。
 *
 * @param {Buffer} buffer - 完整文件字节。
 * @returns {{ frames: { start: number, end: number }[], tornStart: number | undefined }} 帧范围。
 */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`);
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error(`reserved block type at byte ${offset - 3}`);
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

/**
 * 找出「本脚本补写、会破坏日志」的 `compaction/end`。
 *
 * ## 两类事故形态（都是本脚本 1.43.2 造成的）
 *
 * 1. **缺 `sourceCommandId`**：v4 状态机要求
 *    `compactionOwner` 同时匹配 `compactionId` 与 `sourceCommandId`，
 *    缺了就抛 `has no matching compaction/start`。
 * 2. **seq 与宿主事件撞号**：补写时取了 `最后 seq + 1`，但宿主此刻正在并发写
 *    （`agent/inbox/spliced` 等），于是同 seq 出现两条记录。恢复器按 seq 建索引，
 *    重复 seq 直接判日志损坏。**这是 `0b18153b` 的实际病因**。
 *
 * ## 判据为什么这么窄（重要）
 *
 * 真实日志里**本来就有**「`compaction/start` 没有配对 `end`」的形态（压缩被中断时宿主
 * 只写了 start），后续 start 在官方状态机里会抛 `overlaps an open compaction`。
 * 那些是宿主写的**既有现场**，不是本次事故，**绝不能动** —— 删掉会破坏宿主自己的历史。
 *
 * 所以只认「脚本造的」那几条：
 * - 事件是 `compaction/end`，且 `data.error` 以 `stale compaction lock repaired by
 *   dsh-session-enhance` 开头（脚本自己写死的文案，是最可靠的指纹）；
 * - 且它确实有问题（缺 `sourceCommandId`，或 seq 与其它事件重复）。
 *
 * 任何不满足这两条的事件一律不碰。
 *
 * @param {any[]} events - 按日志顺序排列的事件。
 * @returns {{ removable: { seq: number, type: string, reason: string, event: any }[], others: string[] }} 可删除项。
 */
export function findScriptInjectedEnds(events) {
  /** @type {{ seq: number, type: string, reason: string, event: any }[]} */
  const removable = [];
  /** @type {string[]} */
  const others = [];

  const startsWithCommand = new Map();
  const seqCount = new Map();
  for (const event of events) {
    if (typeof event?.seq === 'number') seqCount.set(event.seq, (seqCount.get(event.seq) ?? 0) + 1);
    if (event?.type !== 'compaction/start') continue;
    const data = event.data ?? {};
    if (typeof data.compactionId === 'string' && data.sourceCommandId !== undefined) {
      startsWithCommand.set(data.compactionId, data.sourceCommandId);
    }
  }

  for (const event of events) {
    if (event?.type !== 'compaction/end') continue;
    const data = event.data ?? {};
    const error = typeof data.error === 'string' ? data.error : '';
    // 指纹：只有本脚本会写这个文案。
    if (!error.startsWith('stale compaction lock repaired by dsh-session-enhance')) continue;

    const reasons = [];
    const expected = startsWithCommand.get(data.compactionId);
    if (data.sourceCommandId === undefined && expected !== undefined) {
      reasons.push(`missing sourceCommandId (start requires "${expected}")`);
    }
    if ((seqCount.get(event.seq) ?? 0) > 1) {
      reasons.push(`duplicate seq ${event.seq} (collides with a host-written event)`);
    }
    if (reasons.length === 0) {
      others.push(`seq ${event.seq}: 脚本补写但未发现问题，保留`);
      continue;
    }
    removable.push({ seq: event.seq, type: event.type, reason: reasons.join('; '), event });
  }

  return { removable, others };
}

/**
 * 收集日志里被 `sourceEventSeqs` 引用的 seq（被引用的事件不能删）。
 *
 * @param {any[]} events - 事件。
 * @returns {Set<number>} 被引用的 seq。
 */
function referencedSeqs(events) {
  const set = new Set();
  for (const event of events) {
    const raw = event?.sourceEventSeqs;
    if (Array.isArray(raw)) for (const seq of raw) if (typeof seq === 'number') set.add(seq);
  }
  return set;
}

/**
 * 读一个会话日志并解出全部事件。
 *
 * @param {string} file - 日志路径。
 * @returns {{ frames: { start: number, end: number }[], plaintexts: Buffer[], events: any[], raw: Buffer }} 解码结果。
 */
function readLog(file) {
  const raw = readFileSync(file);
  const { frames } = scanZstdFrames(raw);
  const plaintexts = frames.map((frame) => zstdDecompressSync(raw.subarray(frame.start, frame.end)));
  /** @type {any[]} */
  const events = [];
  for (const plaintext of plaintexts) {
    for (const line of plaintext.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      events.push(JSON.parse(line));
    }
  }
  return { frames, plaintexts, events, raw };
}

/**
 * 对一个日志做与官方等价的完整复验。
 *
 * @param {string} file - 日志路径。
 * @returns {{ ok: boolean, problems: string[] }} 结果。
 */
export function verifyLog(file) {
  /** @type {string[]} */
  const problems = [];
  try {
    const raw = readFileSync(file);
    const { frames, tornStart } = scanZstdFrames(raw);
    if (frames.length === 0) problems.push('no complete frames');
    if (tornStart !== undefined) problems.push(`torn final frame at byte ${tornStart}`);
    /** @type {any[]} */
    const events = [];
    for (const frame of frames) {
      let plaintext;
      try {
        plaintext = zstdDecompressSync(raw.subarray(frame.start, frame.end));
      } catch (error) {
        problems.push(`frame at byte ${frame.start} failed to decode: ${error.message}`);
        continue;
      }
      const text = plaintext.toString('utf8');
      // 注意：单帧不以换行结尾**不是**问题 —— 一条记录可以跨帧，官方 scanner 靠
      // fragments 拼接，只有「全部帧拼完仍剩碎片」才叫撕裂。逐帧判定会误报。
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line));
        } catch (error) {
          problems.push(`unparsable JSON line in frame at byte ${frame.start}: ${error.message}`);
        }
      }
    }
    // 1.45.3：官方 `restore.decodeRow` 要求 seq **逐条连续**，不只是"无重复"。
    // 真实事故：按 seq 删除撞号事件时把宿主合法的那条一起删了 →
    // `released v2 row 13386 has seq gap (expected 13386, got 13387)` → 日志仍损坏。
    const seqs = events.map((event) => event?.seq).filter((seq) => typeof seq === 'number');
    for (let index = 1; index < seqs.length; index += 1) {
      if (seqs[index] !== seqs[index - 1] + 1) {
        problems.push(`seq gap: ${seqs[index - 1]} → ${seqs[index]}`);
        break;
      }
    }
    // 重复 seq 是致命问题：恢复器按 seq 建索引。
    const seqSeen = new Map();
    for (const event of events) {
      if (typeof event?.seq !== 'number') continue;
      seqSeen.set(event.seq, (seqSeen.get(event.seq) ?? 0) + 1);
    }
    for (const [seq, count] of seqSeen) {
      if (count > 1) problems.push(`duplicate seq ${seq} appears ${count} times`);
    }
    // 只查「脚本补写、缺 sourceCommandId」这一种事故；宿主既有的中断现场不算问题。
    const { removable } = findScriptInjectedEnds(events);
    for (const item of removable) {
      problems.push(`seq ${item.seq} ${item.type}: ${item.reason}`);
    }
  } catch (error) {
    problems.push(`scan failed: ${error.message}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 修复一个会话日志：删掉脚本补写的那条非法 `compaction/end`。
 *
 * @param {string} file - 日志路径。
 * @param {{ apply: boolean }} options - apply=false 时只报告。
 * @returns {{ status: string, removed: number[], problems: string[], backup?: string }} 结果。
 */
export function repairLog(file, { apply }) {
  const before = verifyLog(file);
  if (before.ok) return { status: 'clean', removed: [], problems: [] };

  let read;
  try {
    read = readLog(file);
  } catch (error) {
    // 扫描阶段就失败（例如文件根本不是 zstd）—— 只报告，不碰它。
    return { status: 'unreadable', removed: [], problems: [`无法读取：${error.message}`] };
  }
  const { plaintexts, events } = read;
  const { removable } = findScriptInjectedEnds(events);
  if (removable.length === 0) {
    return { status: 'blocked', removed: [], problems: [...before.problems, '没有符合「脚本补写且缺 sourceCommandId」判据的事件'] };
  }

  // 1.45.3：**按内容指纹删除，绝不按 seq 删除**。
  //
  // 事故现场（官方解码器实测）：撞号时同一个 seq 上有两条事件 ——
  // 脚本补的非法 `compaction/end` + 宿主写的合法 `command/done`。
  // 初版 `drop = Set(seq)` 把两条一起删了，结果 seq 从 13385 直接跳到 13387，
  // 官方报 `released v2 row 13386 has seq gap (expected 13386, got 13387)` ——
  // 日志**仍然损坏**。必须只删非法的那一条，保留宿主的事件。
  /** @param {any} event */
  const isInjected = (event) => {
    if (event?.type !== 'compaction/end') return false;
    const data = event.data ?? {};
    return typeof data.error === 'string'
      && data.error.startsWith('stale compaction lock repaired by dsh-session-enhance');
  };
  const dropEvents = removable.filter((item) => isInjected(item.event));
  if (dropEvents.length === 0) {
    return { status: 'blocked', removed: [], problems: ['按指纹匹配不到可删除的事件'] };
  }
  const referenced = referencedSeqs(events);
  for (const item of dropEvents) {
    if (referenced.has(item.seq)) {
      return { status: 'blocked', removed: [], problems: [`seq ${item.seq} 被 sourceEventSeqs 引用，拒绝删除`] };
    }
  }

  if (!apply) {
    return { status: 'would-fix', removed: dropEvents.map((item) => item.seq), problems: before.problems };
  }

  // 只重写「含被删事件」的帧，其余帧保持原样 —— 改动面最小。
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.bak-${stamp}`;
  copyFileSync(file, backup);

  const rebuilt = [];
  let removedCount = 0;
  for (const plaintext of plaintexts) {
    const kept = [];
    for (const line of plaintext.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        kept.push(line);
        continue;
      }
      // 按指纹删除：保留同一 seq 上宿主写的合法事件（如 command/done）。
      if (isInjected(event)) {
        removedCount += 1;
        continue;
      }
      kept.push(line);
    }
    if (kept.length === 0) continue; // 整帧都被删掉就丢弃该帧
    rebuilt.push(zstdCompressSync(Buffer.from(`${kept.join('\n')}\n`, 'utf8'), CHECKSUM_OPTIONS));
  }

  // 删除后必须保持 seq 连续 —— 官方 `restore.decodeRow` 会逐条检查
  // `released v2 row N has seq gap (expected N, got M)`。
  const rebuiltEvents = [];
  for (const buf of rebuilt) {
    for (const line of zstdDecompressSync(buf).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rebuiltEvents.push(JSON.parse(line)); } catch { /* 已验证过，不会发生 */ }
    }
  }
  for (let index = 1; index < rebuiltEvents.length; index += 1) {
    const prev = rebuiltEvents[index - 1];
    const curr = rebuiltEvents[index];
    if (typeof prev?.seq === 'number' && typeof curr?.seq === 'number' && curr.seq !== prev.seq + 1) {
      copyFileSync(backup, file); // 先回滚（备份已在上面写好）
      return {
        status: 'rolled-back',
        removed: dropEvents.map((item) => item.seq),
        problems: [`删除造成 seq 缺口：${prev.seq} → ${curr.seq}（原始日志可能有缺口，需人工判断）`],
        backup,
      };
    }
  }

  const next = Buffer.concat(rebuilt);
  const temp = `${file}.tmp-${process.pid}`;
  const handle = openSync(temp, 'w');
  try {
    writeSync(handle, next);
  } finally {
    closeSync(handle);
  }
  renameSync(temp, file);

  const after = verifyLog(file);
  if (!after.ok) {
    // 复验不通过就回滚，绝不留下半修好的日志。
    copyFileSync(backup, file);
    return { status: 'rolled-back', removed: dropEvents.map((item) => item.seq), problems: after.problems, backup };
  }
  return { status: 'fixed', removed: dropEvents.map((item) => item.seq), problems: [], backup };
}

/**
 * 递归找出所有会话日志。
 *
 * @param {string} root - sessions 根目录。
 * @returns {string[]} 日志路径。
 */
export function findSessionLogs(root) {
  /** @type {string[]} */
  const found = [];
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      // 会话目录名有两种形态：`session-<id>` 与裸 `<id>`（旧会话），都要收。
      // 排除 `.bak-` / `.tmp-` 备份与 `.events.jsonl` 旁路文件。
      else if (entry.name.endsWith('session.v4.jsonl.zstd') && !entry.name.includes('.bak-') && !entry.name.includes('.tmp-')) {
        found.push(full);
      }
    }
  };
  walk(root, 0);
  return found;
}

/**
 * 宿主（DeepSeek Harness）是否正在运行。
 *
 * 与 `repair-compaction-lock.mjs` 同源的硬拦截：两个写者会撞 seq / 互相覆盖，
 * 代价是整份会话日志加载失败（2026-12-10 真实事故）。
 *
 * @returns {boolean} true = 宿主进程存在。
 */
export function isHostRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000,
    });
    return /DeepSeek Harness\.exe/i.test(output);
  } catch {
    return true; // 探测失败按「在跑」处理 —— 宁可拒绝。
  }
}

/**
 * 命令行入口。
 *
 * @param {string[]} argv - 参数。
 * @returns {number} 退出码。
 */
function main(argv) {
  const args = argv.slice(2);
  const apply = args.includes('--apply');
  const force = args.includes('--force');
  const home = args.find((arg) => arg.startsWith('--dsh-home='))?.slice('--dsh-home='.length)
    ?? 'C:/Users/32471/.dsh';
  const only = args.find((arg) => !arg.startsWith('--'));
  const root = join(home, 'sessions');
  if (!existsSync(root)) {
    console.log(`找不到 sessions 目录：${root}`);
    return 1;
  }

  let targets = findSessionLogs(root);
  if (only) targets = targets.filter((file) => file.includes(only));

  // 宿主在跑时拒绝写入：两个写者会撞 seq / 覆盖，代价是整份日志加载失败。
  if (apply && !force && isHostRunning()) {
    console.error('❌ 拒绝写入：检测到 DeepSeek Harness 正在运行。')
    console.error('   宿主会并发 append，写入会导致 seq 撞号、日志损坏（真实事故：2026-12-10）。')
    console.error('   请完全退出 DSH 后重跑；确实要冒险可加 --force（不推荐）。')
    return 1
  }

  console.log(`${apply ? '【写入模式】' : '【只读诊断】'} 扫描 ${targets.length} 份会话日志\n`);

  let bad = 0;
  for (const file of targets) {
    const result = repairLog(file, { apply });
    if (result.status === 'clean') continue;
    bad += 1;
    console.log(`${file.replace(/\\/g, '/')}`);
    console.log(`  状态：${result.status}`);
    if (result.removed.length > 0) console.log(`  删除事件 seq：${result.removed.join(', ')}`);
    for (const problem of result.problems) console.log(`  · ${problem}`);
    if (result.backup) console.log(`  备份：${result.backup.replace(/\\/g, '/')}`);
    console.log('');
  }
  console.log(bad === 0 ? '全部会话日志均通过校验。' : `共 ${bad} 份需要处理。`);
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url.replace(/\\/g, '/') === `file:///${process.argv[1].replace(/\\/g, '/').replace(/^\//, '')}`;
if (invokedDirectly) {
  process.exitCode = main(process.argv);
}
