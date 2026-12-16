#!/usr/bin/env node
/**
 * 修复「会话历史引用了本机附件库里已经不存在的图片对象」的会话日志。
 *
 * 症状：每次模型请求都在本地准备阶段失败，报
 * `ATTACHMENT_NOT_FOUND: Attachment object is missing.`，与模型、网络无关。
 * 如果 provider 配了 `retryPolicy.mode: always`，它会被当作可重试错误无限重试
 * （2026-12-15 实测：两个会话各重试 1500+ 次、持续 4 小时，直到用户中止）。
 *
 * 修法：只把模型可见的 `user/message` 事件中「本机附件库找不到对象」的 `image`
 * 块替换成文字占位（保留文件名、sha256、尺寸、字节数与原话）；其他事件、帧边界、
 * seq 全部原样不动。原图片内容无法凭空恢复，这里只解除对缺失对象的引用。
 *
 * 默认 dry-run；`--apply` 先备份、写临时文件再替换。写入前做并发保护
 * （size/mtime 变化即中止），写入后用 DSH 官方 `validateSessionLog`
 * （从 app.asar 抽出，0.3.0-rc.2 起位于 `@deepseek-ai/dsh-session-store`）复验。
 *
 * 用法：
 *   node scripts/repair-missing-attachments.mjs <session.v4.jsonl.zstd> [...] [--apply] [--dsh-home <dir>] [--asar <path>]
 *
 * `--dsh-home` 省略时取 `$DSH_HOME`，再退回 `~/.dsh`；附件对象路径为
 * `<DSH_HOME>/attachments/v1/objects/<sha 前 2 位>/<sha>`。
 *
 * 注意：DSH 运行时把会话缓存在内存里。直接改盘后需要**完全退出并重开 DSH**，
 * 新进程才会从修复后的日志恢复；否则下一次唤醒仍用旧内存里的历史再报一次。
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { DEFAULT_ASAR, validateWithDsh } from './lib/session-validator.mjs';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const PLACEHOLDER_PREFIX = '[原图片附件已丢失，已无法读取：';

/**
 * 解析 DSH_HOME：显式参数 > 环境变量 DSH_HOME > `~/.dsh`。
 * @param {string} [explicit] - `--dsh-home` 的值。
 * @param {NodeJS.ProcessEnv} [env] - 环境变量（测试注入）。
 * @returns {string} DSH_HOME 绝对路径。
 */
export function resolveDshHome(explicit, env = process.env) {
  if (explicit !== undefined && explicit !== '') return resolve(explicit);
  if (env && typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '') return resolve(env.DSH_HOME);
  return join(homedir(), '.dsh');
}

/**
 * 缺失图片块的文字占位（保留可辨认信息，不伪造图片内容）。
 * @param {object} attachment - 原 `image` 块的 attachment 引用。
 * @returns {string} 占位文本。
 */
export function placeholderFor(attachment) {
  const hash = String(attachment.attachmentId).replace(/^sha256:/, '');
  const dims = attachment.width && attachment.height ? `${attachment.width}×${attachment.height}，` : '';
  const bytes = typeof attachment.bytes === 'number' ? `${attachment.bytes} 字节，` : '';
  const name = attachment.name ? `${attachment.name}，` : '';
  return `${PLACEHOLDER_PREFIX}${name}sha256:${hash}，${dims}${bytes}本地附件库中找不到该对象]`;
}

/**
 * 把多帧 zstd 日志拆为帧（保留原始帧字节，供未修改的帧原样写回）。
 * @param {Buffer} buf - 日志文件内容。
 * @returns {{ raw: Buffer, text: string }[]} 帧数组。
 */
export function splitFrames(buf) {
  const starts = [];
  let idx = 0;
  while (true) {
    const p = buf.indexOf(MAGIC, idx);
    if (p < 0) break;
    starts.push(p);
    idx = p + 4;
  }
  if (starts.length === 0 || starts[0] !== 0) throw new Error('不是多帧 zstd 会话日志（起始处没有 zstd 帧）');
  const frames = [];
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
    const raw = buf.subarray(starts[i], end);
    frames.push({ raw, text: zstdDecompressSync(raw).toString('utf8') });
  }
  return frames;
}

/**
 * 把帧拆成带坐标的行（保留空行/trailing 换行语义，编辑后按 split('\n').join('\n') 还原）。
 * @param {{ text: string }[]} frames - splitFrames 的结果。
 * @returns {{ frame: number, lineInFrame: number, text: string }[]} 行列表。
 */
export function flattenLines(frames) {
  const lines = [];
  for (let fi = 0; fi < frames.length; fi += 1) {
    const parts = frames[fi].text.split('\n');
    for (let li = 0; li < parts.length; li += 1) {
      lines.push({ frame: fi, lineInFrame: li, text: parts[li] });
    }
  }
  return lines;
}

/**
 * 找出模型可见 `user/message` 中引用了缺失附件对象的 image 块，生成替换后的行。
 * 只改 `user/message`（模型请求历史读的就是它）；`agent/inbox/spliced` 等仅作历史记录，不动。
 *
 * @param {{ frame: number, lineInFrame: number, text: string }[]} lines - flattenLines 的结果。
 * @param {(sha256: string) => boolean} exists - 附件对象是否存在。
 * @returns {{ edits: { seq: number, frame: number, lineInFrame: number, oldLine: string, newLine: string }[], missingHashes: string[] }} 结果。
 */
export function collectRepairEdits(lines, exists) {
  const edits = [];
  const missing = new Set();
  for (const line of lines) {
    if (!line.text.trim()) continue;
    let event;
    try {
      event = JSON.parse(line.text);
    } catch {
      throw new Error(`第 ${line.frame} 帧含非法 JSON 行`);
    }
    if (event.type !== 'user/message') continue;
    const content = event.data?.content;
    if (!Array.isArray(content)) continue;
    let changed = false;
    const next = [];
    for (const part of content) {
      if (part && part.type === 'image' && part.attachment
        && typeof part.attachment.attachmentId === 'string'
        && part.attachment.attachmentId.startsWith('sha256:')) {
        const hash = part.attachment.attachmentId.slice('sha256:'.length);
        if (!exists(hash)) {
          missing.add(part.attachment.attachmentId);
          next.push({ type: 'text', text: placeholderFor(part.attachment) });
          changed = true;
          continue;
        }
      }
      next.push(part);
    }
    if (changed) {
      const nextEvent = JSON.parse(JSON.stringify(event));
      nextEvent.data.content = next;
      edits.push({ seq: event.seq, frame: line.frame, lineInFrame: line.lineInFrame, oldLine: line.text, newLine: JSON.stringify(nextEvent) });
    }
  }
  return { edits, missingHashes: [...missing] };
}

/**
 * 只重压缩被修改的帧，其余帧原样保留；返回重建后的日志字节。
 * @param {{ raw: Buffer, text: string }[]} frames - 原帧。
 * @param {{ frame: number, lineInFrame: number, newLine: string }[]} edits - 行替换。
 * @returns {Buffer} 新日志内容。
 */
export function rebuildFrames(frames, edits) {
  const byFrame = new Map();
  for (const edit of edits) {
    if (!byFrame.has(edit.frame)) byFrame.set(edit.frame, new Map());
    byFrame.get(edit.frame).set(edit.lineInFrame, edit.newLine);
  }
  const out = [];
  for (let fi = 0; fi < frames.length; fi += 1) {
    const map = byFrame.get(fi);
    if (!map) {
      out.push(frames[fi].raw);
      continue;
    }
    const parts = frames[fi].text.split('\n');
    for (const [li, newLine] of map) parts[li] = newLine;
    out.push(zstdCompressSync(Buffer.from(parts.join('\n'), 'utf8')));
  }
  return Buffer.concat(out);
}

/** 统计模型可见 user/message 中仍引用缺失对象的 image 块数量（最终自检）。 */
function countStaleImages(events, exists) {
  let count = 0;
  for (const event of events) {
    if (event.type !== 'user/message') continue;
    for (const part of event.data?.content ?? []) {
      if (part?.type === 'image' && typeof part.attachment?.attachmentId === 'string' && part.attachment.attachmentId.startsWith('sha256:')) {
        const hash = part.attachment.attachmentId.slice('sha256:'.length);
        if (!exists(hash)) count += 1;
      }
    }
  }
  return count;
}

function parseJsonLines(lines) {
  const nonEmpty = lines.filter((l) => l.text.trim() !== '');
  let header;
  const events = [];
  for (const l of nonEmpty) {
    const o = JSON.parse(l.text);
    if (o.type === 'session') header = o;
    else events.push(o);
  }
  if (header === undefined) throw new Error('日志里没有 session header');
  return { header, events, count: nonEmpty.length };
}

/**
 * 处理一份日志文件（dry-run 或写回）。
 * @param {string} target - `session.v4.jsonl.zstd` 路径。
 * @param {{ apply: boolean, dshHome: string, asarPath?: string }} options - 选项。
 * @returns {Promise<{ changed: boolean, backup?: string }>} 结果。
 */
export async function processSessionFile(target, options) {
  const { apply, dshHome, asarPath = DEFAULT_ASAR } = options;
  const exists = (hash) => fs.existsSync(join(dshHome, 'attachments', 'v1', 'objects', hash.slice(0, 2), hash));
  console.log(`\n=== ${target}`);
  const statAtRead = fs.statSync(target);
  const original = fs.readFileSync(target);
  const frames = splitFrames(original);
  const lines = flattenLines(frames);
  const before = parseJsonLines(lines);
  console.log(`session=${before.header.id} events=${before.events.length} frames=${frames.length} bytes=${original.length}`);
  if (!before.events.every((e, i) => e.seq === i)) throw new Error('修复前 seq 不连续，拒绝处理');

  const { edits, missingHashes } = collectRepairEdits(lines, exists);
  console.log(`缺失图片引用：${missingHashes.length} 个对象${missingHashes.length ? `（${missingHashes.map((h) => h.slice(0, 15)).join(', ')}…）` : ''}`);
  for (const ed of edits) console.log(`  改写 user/message seq ${ed.seq}（帧 ${ed.frame}）`);
  if (edits.length === 0) {
    console.log(missingHashes.length === 0
      ? '没有缺失的图片附件引用，无需修复'
      : '缺失引用不在模型可见的 user/message 事件里，本脚本不处理');
    return { changed: false };
  }

  const rebuilt = rebuildFrames(frames, edits);
  const after = parseJsonLines(flattenLines(splitFrames(rebuilt)));
  if (JSON.stringify(after.header) !== JSON.stringify(before.header)) throw new Error('重建后 header 变化');
  if (after.events.length !== before.events.length) throw new Error('重建后事件数变化');
  const changedSeqs = new Set(edits.map((e) => e.seq));
  let changedCount = 0;
  for (let i = 0; i < before.events.length; i += 1) {
    if (JSON.stringify(before.events[i]) === JSON.stringify(after.events[i])) continue;
    changedCount += 1;
    if (!changedSeqs.has(before.events[i].seq)) throw new Error(`重建后出现预期之外的改动（seq ${before.events[i].seq}）`);
  }
  if (changedCount !== edits.length) throw new Error(`改动数量与预期不符：${changedCount} vs ${edits.length}`);
  if (!after.events.every((e, i) => e.seq === i)) throw new Error('重建后 seq 不连续');
  const stale = countStaleImages(after.events, exists);
  if (stale !== 0) throw new Error(`重建后仍有 ${stale} 个缺失引用`);
  if (!JSON.stringify(after.events).includes(PLACEHOLDER_PREFIX)) throw new Error('重建后未找到占位文本');
  console.log(`重建：${frames.length} 帧，${original.length} -> ${rebuilt.length} 字节，改动 ${changedCount} 条事件`);

  const validated = await validateWithDsh(after.header, after.events, asarPath);
  console.log(`DSH validateSessionLog：通过（${validated.events} 条事件）`);

  if (!apply) {
    console.log('DRY-RUN OK：未写入任何文件；加 --apply 才会写回（会先备份）');
    return { changed: false };
  }

  const statBeforeWrite = fs.statSync(target);
  if (statBeforeWrite.size !== statAtRead.size || statBeforeWrite.mtimeMs !== statAtRead.mtimeMs) {
    throw new Error('文件在本次修复期间被写入过（size/mtime 变化），为避免覆盖并发追加的事件而中止；请等会话空闲或重启 DSH 后重试');
  }
  const backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (!fs.existsSync(backup)) fs.copyFileSync(target, backup);
  const tmp = `${target}.repair-tmp-${process.pid}`;
  fs.writeFileSync(tmp, rebuilt);
  fs.renameSync(tmp, target);
  console.log(`已写回，备份：${backup}`);

  // 从磁盘复读并复验
  const final = parseJsonLines(flattenLines(splitFrames(fs.readFileSync(target))));
  if (!final.events.every((e, i) => e.seq === i)) throw new Error('写回后 seq 不连续');
  if (countStaleImages(final.events, exists) !== 0) throw new Error('写回后仍有缺失引用');
  await validateWithDsh(final.header, final.events, asarPath);
  console.log('写回后复验：通过');
  return { changed: true, backup };
}

function parseArgs(argv) {
  const take = (name) => {
    const i = argv.indexOf(name);
    if (i === -1) return undefined;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} 需要一个参数`);
    return value;
  };
  const dshHomeFlag = take('--dsh-home');
  const asarPath = take('--asar');
  const valueIndexes = new Set();
  for (const name of ['--dsh-home', '--asar']) {
    const i = argv.indexOf(name);
    if (i !== -1) { valueIndexes.add(i); valueIndexes.add(i + 1); }
  }
  const targets = argv.filter((a, i) => !a.startsWith('--') && !valueIndexes.has(i));
  return { apply: argv.includes('--apply'), dshHome: resolveDshHome(dshHomeFlag), asarPath: asarPath ?? DEFAULT_ASAR, targets };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error.message ?? error));
    process.exit(2);
  }
  if (options.targets.length === 0) {
    console.error('用法: node scripts/repair-missing-attachments.mjs <session.v4.jsonl.zstd> [...] [--apply] [--dsh-home <dir>] [--asar <app.asar>]');
    process.exit(2);
  }
  for (const target of options.targets) {
    await processSessionFile(target, options);
  }
}

if (process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase()) {
  main().catch((error) => {
    console.error('失败：', error?.stack ?? String(error));
    process.exit(1);
  });
}
