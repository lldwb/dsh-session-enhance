/**
 * 全库会话取证：聚合 `compaction/*` 事件的失败原因与耗时。
 *
 * DSH 的 `session.v4.jsonl.zstd` 是**逐帧追加**的（每条事件一个 zstd 帧），
 * `zstdDecompressSync` 只解第一帧 —— 必须按帧魔数切开后逐帧解压。
 *
 * 用法：node scripts/audit-compaction.mjs [--dsh-home <path>] [--top N] [--session <id>]
 * 只读，不改任何会话文件。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const args = process.argv.slice(2);
const pick = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : fallback;
};
const DSH_HOME = pick('--dsh-home', join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh'));
const TOP = Number(pick('--top', '15'));
const ONLY = pick('--session', '');
const SESSIONS = join(DSH_HOME, 'sessions');

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 递归找出所有会话日志。 */
function* walk(dir, depth = 0) {
  if (depth > 4) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full, depth + 1);
    else if (entry.name.startsWith('session.v4.jsonl') && entry.name.endsWith('.zstd')) yield full;
  }
}

/**
 * 读一份会话日志的事件数组。
 *
 * @param {string} file - 日志路径。
 * @returns {any[] | null} 事件；读不了返回 null。
 */
function readEvents(file) {
  let raw;
  try {
    raw = readFileSync(file);
  } catch {
    return null;
  }
  // 逐帧切分：找到所有帧魔数位置。
  const offsets = [];
  for (let index = 0; index <= raw.length - 4; index += 1) {
    if (
      raw[index] === ZSTD_MAGIC[0]
      && raw[index + 1] === ZSTD_MAGIC[1]
      && raw[index + 2] === ZSTD_MAGIC[2]
      && raw[index + 3] === ZSTD_MAGIC[3]
    ) {
      offsets.push(index);
    }
  }
  if (offsets.length === 0) return null;
  const events = [];
  for (let frame = 0; frame < offsets.length; frame += 1) {
    const start = offsets[frame];
    const end = frame + 1 < offsets.length ? offsets[frame + 1] : raw.length;
    let text;
    try {
      text = zstdDecompressSync(raw.subarray(start, end)).toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // 损坏行跳过。
      }
    }
  }
  return events;
}

/** 把数字串归一，避免同一类错误因数值不同被拆成很多簇。 */
function normalizeError(text) {
  return String(text)
    .replace(/\d{4,}/g, 'N')
    .replace(/session-[0-9a-f-]+/gi, 'session-X')
    .slice(0, 130);
}

const errorClusters = new Map();
const sessionStats = [];
let totalSessions = 0;
let withCompaction = 0;
let totalStarts = 0;
let totalEnds = 0;
let totalFailures = 0;
let unpairedStarts = 0;

for (const file of walk(SESSIONS)) {
  if (ONLY !== '' && !file.includes(ONLY)) continue;
  totalSessions += 1;
  const events = readEvents(file);
  if (events === null) continue;
  let starts = 0;
  let ends = 0;
  let failures = 0;
  const localErrors = new Map();
  let lastStartSeq = null;
  for (const event of events) {
    const type = event?.type;
    if (type === 'compaction/start') {
      starts += 1;
      lastStartSeq = event?.seq ?? null;
    } else if (type === 'compaction/end') {
      ends += 1;
      lastStartSeq = null;
      const error = event?.data?.error;
      if (error !== undefined && error !== null && error !== '') {
        failures += 1;
        const key = normalizeError(error);
        errorClusters.set(key, (errorClusters.get(key) ?? 0) + 1);
        localErrors.set(key, (localErrors.get(key) ?? 0) + 1);
      }
    }
  }
  totalStarts += starts;
  totalEnds += ends;
  totalFailures += failures;
  if (lastStartSeq !== null) unpairedStarts += 1;
  if (starts === 0 && ends === 0) continue;
  withCompaction += 1;
  sessionStats.push({
    file,
    starts,
    ends,
    failures,
    localErrors,
    dangling: lastStartSeq !== null,
    size: (() => {
      try {
        return statSync(file).size;
      } catch {
        return 0;
      }
    })(),
  });
}

console.log(`会话日志总数: ${totalSessions}`);
console.log(`含压缩事件的会话: ${withCompaction}`);
console.log(`compaction/start: ${totalStarts}   compaction/end: ${totalEnds}   失败: ${totalFailures}`);
console.log(`有未配对 compaction/start 的会话（会话级压缩锁）: ${unpairedStarts}`);
console.log('');
console.log('=== 失败原因聚类（全库） ===');
for (const [key, count] of [...errorClusters.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP)) {
  console.log(`${String(count).padStart(6)}  ${key}`);
}
console.log('');
console.log('=== 失败最多的会话 ===');
for (const stat of [...sessionStats].sort((a, b) => b.failures - a.failures).slice(0, TOP)) {
  if (stat.failures === 0) break;
  console.log(
    `${String(stat.failures).padStart(5)} 失败 / ${stat.starts} start / ${stat.ends} end`
      + `${stat.dangling ? ' / 有残留锁' : ''}  ${stat.file.replace(SESSIONS, '')}`,
  );
  for (const [key, count] of [...stat.localErrors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
    console.log(`        ${count} × ${key.slice(0, 110)}`);
  }
}
