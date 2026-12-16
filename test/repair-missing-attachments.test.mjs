/**
 * 1.45.9：缺失附件修复脚本（scripts/repair-missing-attachments.mjs）的纯逻辑单测。
 *
 * 复现的现场（2026-12-15）：会话历史里的 user/message 引用图片附件对象，
 * 但 `~/.dsh/attachments/v1/objects` 里对象已不存在；每次模型请求在本地准备阶段失败
 * `ATTACHMENT_NOT_FOUND`，配合 retryPolicy.mode=always 两个会话各重试 1500+ 次。
 * 修复只把模型可见的 user/message 里缺失的 image 块换成文字占位，其他事件/帧/字节不动。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import {
  collectRepairEdits,
  flattenLines,
  placeholderFor,
  rebuildFrames,
  resolveDshHome,
  splitFrames,
} from '../scripts/repair-missing-attachments.mjs';

const MISSING = 'a'.repeat(64);
const PRESENT = 'b'.repeat(64);

function frameOf(text) {
  return { raw: zstdCompressSync(Buffer.from(text, 'utf8')), text };
}

function makeLog() {
  const header = JSON.stringify({ type: 'session', version: 4, id: 'session-test', createdAt: 1 });
  const spliced = JSON.stringify({
    type: 'agent/inbox/spliced', seq: 0, time: 1,
    data: {
      target: 'next-turn', start: 0,
      inserted: [{
        role: 'user', id: 'm0',
        content: [{ type: 'image', attachment: { attachmentId: `sha256:${MISSING}`, mediaType: 'image/png', width: 100, height: 50, bytes: 1234, name: 'a.png' } }],
      }],
    },
  });
  const lostUser = JSON.stringify({
    type: 'user/message', seq: 1, time: 2,
    data: {
      role: 'user', id: 'm1', source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: `sha256:${MISSING}`, mediaType: 'image/png', width: 100, height: 50, bytes: 1234, name: 'a.png' } },
        { type: 'text', text: '这个核查一下' },
      ],
    },
  });
  const assistant = JSON.stringify({ type: 'assistant/message', seq: 2, time: 3, data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } } });
  const keptUser = JSON.stringify({
    type: 'user/message', seq: 3, time: 4,
    data: {
      role: 'user', id: 'm3', source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: `sha256:${PRESENT}`, mediaType: 'image/jpeg', width: 10, height: 20, bytes: 99, name: 'ok.jpg' } },
        { type: 'text', text: '这张还在' },
      ],
    },
  });
  // 模拟 DSH 的真实帧形态：一次 append 一帧，也允许一帧多行
  const frames = [
    frameOf(`${header}\n`),
    frameOf(`${spliced}\n`),
    frameOf(`${lostUser}\n`),
    frameOf(`${assistant}\n${keptUser}\n`),
  ];
  return { frames, header, lostUser };
}

test('占位文本保留文件名、完整 hash、尺寸与字节数', () => {
  const text = placeholderFor({ attachmentId: `sha256:${MISSING}`, width: 1757, height: 2385, bytes: 220450, name: '6d533bf7.jpg' });
  assert.match(text, /^\[原图片附件已丢失，已无法读取：/);
  assert.ok(text.includes('6d533bf7.jpg'));
  assert.ok(text.includes(`sha256:${MISSING}`));
  assert.ok(text.includes('1757×2385'));
  assert.ok(text.includes('220450 字节'));
});

test('只改模型可见的 user/message 中缺失的 image 块；存在的图片与 spliced 事件不动', () => {
  const { frames } = makeLog();
  const lines = flattenLines(frames);
  const exists = (hash) => hash === PRESENT;
  const { edits, missingHashes } = collectRepairEdits(lines, exists);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].seq, 1);
  assert.deepEqual(missingHashes, [`sha256:${MISSING}`]);

  const next = JSON.parse(edits[0].newLine);
  assert.equal(next.data.content.length, 2);
  assert.equal(next.data.content[0].type, 'text');
  assert.ok(next.data.content[0].text.includes('a.png'));
  assert.equal(next.data.content[1].text, '这个核查一下');
  // 其余字段（id/source/time/seq）保持不变
  const before = JSON.parse(edits[0].oldLine);
  assert.equal(next.seq, before.seq);
  assert.deepEqual(next.data.source, before.data.source);
  assert.equal(next.data.id, before.data.id);
  // 已存在的图片没有被替换
  assert.ok(!edits.some((e) => e.seq === 3));
  // 仅作历史记录的 spliced 事件没有被改
  assert.ok(!edits.some((e) => e.seq === 0));
});

test('rebuildFrames 保持未改帧字节不变、多行帧内只替换目标行且行数/顺序/其他内容不变', () => {
  const { frames } = makeLog();
  const lines = flattenLines(frames);
  const { edits } = collectRepairEdits(lines, (hash) => hash === PRESENT);
  const rebuilt = rebuildFrames(frames, edits);
  const outFrames = splitFrames(rebuilt);
  assert.equal(outFrames.length, frames.length);
  // 没有修改的帧逐字节保留
  assert.deepEqual(outFrames[0].raw, frames[0].raw);
  assert.deepEqual(outFrames[1].raw, frames[1].raw);
  assert.deepEqual(outFrames[3].raw, frames[3].raw);
  // 修改的帧仍是合法 zstd，且只改了一行
  const beforeLines = frames[2].text.split('\n');
  const afterLines = outFrames[2].text.split('\n');
  assert.equal(afterLines.length, beforeLines.length);
  assert.equal(afterLines[0], edits[0].newLine);
  assert.equal(afterLines[1], '');
  // 全量行数一致
  assert.equal(flattenLines(outFrames).length, lines.length);
  // 再扫一遍：不再有缺失引用（以 exists 只认 PRESENT 为准）
  const second = collectRepairEdits(flattenLines(outFrames), (hash) => hash === PRESENT);
  assert.equal(second.edits.length, 0);
  assert.deepEqual(second.missingHashes, []);
});

test('DSH_HOME 解析优先级：显式参数 > 环境变量 > ~/.dsh', () => {
  const explicit = join(tmpdir(), 'dsh-home-explicit');
  const envHome = join(tmpdir(), 'dsh-home-env');
  assert.equal(resolveDshHome(explicit, { DSH_HOME: envHome }), resolve(explicit));
  assert.equal(resolveDshHome(undefined, { DSH_HOME: envHome }), resolve(envHome));
  assert.ok(resolveDshHome(undefined, {}).endsWith('.dsh'));
  // 确认 zstd 可用（脚本依赖 Node 原生 zstd）
  assert.ok(zstdDecompressSync(zstdCompressSync(Buffer.from('ok'))).toString('utf8') === 'ok');
});
