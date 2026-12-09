/**
 * 会话级「压缩锁」检测（1.43.2）。
 *
 * ## 为什么需要它
 *
 * 官方 `compaction-basic` 用**日志标记**做会话级互斥：
 * `assertNoActiveCompaction(session)` 从日志尾部往前找第一个
 * `compaction/start` 或 `compaction/end`——若是 `start`（未配对）且其后没有
 * `session/end-seed`，就判定「压缩进行中」，手动/自动压缩都会被拒。
 *
 * 于是「上次压缩被宿主强杀 / 重启 / 崩溃打断」会在日志里留下一个**永久的**
 * `compaction/start`，此后该会话**永远**压不了；而界面/接口只回一句
 * `Compaction is unavailable because this process has an active compaction…`，
 * 用户无法区分「另一个会话在压」与「这个会话被自己的残留标记锁死」。
 *
 * 本模块只做**只读判定**，供 Host 在压缩失败时给出可执行的诊断
 * （真正的修复见 `scripts/repair-compaction-lock.mjs`，默认 dry-run）。
 *
 * ## 判定规则（与官方逐字对齐）
 *
 * 1. 从尾部往前找第一个 `compaction/start` 或 `compaction/end`；
 * 2. 第一个是 `end` → 未锁；
 * 3. 第一个是 `start` → 再找它之后有没有 `session/end-seed`：有 → 未锁；没有 → **锁住**；
 * 4. 没有任何 compaction 标记 → 未锁。
 *
 * @module dsh-session-enhance/lib/compact/lock
 */

/**
 * 检测一份会话事件列表里的压缩锁状态。
 *
 * @param {readonly any[]} events - 事件（按 seq 升序；允许带 seq/time/type/data）。
 * @returns {{ locked: boolean, startSeq: number | null, lastEndSeedSeq: number | null }} 锁状态。
 */
export function inspectCompactionLock(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return { locked: false, startSeq: null, lastEndSeedSeq: null };
  }
  let startSeq = null;
  let lastEndSeedSeq = null;
  // 尾部往前：先确定「最近的 compaction 标记」，同时记录最后一条 end-seed。
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    const type = event?.type;
    const seq = typeof event?.seq === 'number' ? event.seq : null;
    if (lastEndSeedSeq === null && type === 'session/end-seed' && seq !== null) lastEndSeedSeq = seq;
    if (type === 'compaction/end') {
      // 最近的标记是 end：没有残留 start。
      return { locked: false, startSeq: null, lastEndSeedSeq };
    }
    if (type === 'compaction/start') {
      startSeq = seq;
      break;
    }
  }
  if (startSeq === null) return { locked: false, startSeq: null, lastEndSeedSeq };
  const locked = lastEndSeedSeq === null || lastEndSeedSeq < startSeq;
  return { locked, startSeq, lastEndSeedSeq };
}

/**
 * 把锁状态转成一句可读诊断（供 `lastError` / 压缩失败文案使用）。
 *
 * @param {{ locked: boolean, startSeq: number | null }} state - `inspectCompactionLock` 的结果。
 * @returns {string} 诊断文本；未锁时返回空串。
 */
export function describeCompactionLock(state) {
  if (state?.locked !== true) return '';
  const seq = state.startSeq === null ? '?' : String(state.startSeq);
  return `会话日志里有一次未收尾的压缩（compaction/start seq ${seq} 之后没有 compaction/end，`
    + '也没有 session/end-seed）：这是上次压缩被中断留下的会话级锁，重启应用不会清除，'
    + '需要补一条 compaction/end（见插件 scripts/repair-compaction-lock.mjs，默认 dry-run）。';
}
