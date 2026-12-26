/**
 * 组件化契约回归（2.2.0/2.2.1）。
 *
 * 拆组件时最容易漏的几处：Loader 行 ↔ 入口模块 ↔ 目录 ↔ locale 两件套 ↔
 * package.json 的 exports/files；以及把默认开启功能的开关从主行配置搬到组件行后，
 * 旧 profile 的 opt-out 键被静默忽略。这里把两件事都锁成测试。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import * as copyEntry from '../index.js';
import * as shareEntry from '../share/index.js';
import * as retryEntry from '../retry/index.js';
import * as offpeakEntry from '../offpeak/index.js';
import * as sideaskEntry from '../sideask/index.js';
import * as memoryEntry from '../memory/index.js';
import * as cuaEntry from '../cua/index.js';
import * as timeoutEntry from '../timeout/index.js';
import {
  readActiveMemoryHygieneDiagnostics,
  readLegacyMemoryHygieneEnabled,
} from '../lib/memory-hygiene.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const patchText = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');

/** 读 cordis.patch.yml 的 insert 行（只覆盖本插件使用的简单块风格）。 */
function readPatchRows(text) {
  const rows = [];
  const pattern = /-\s+id:\s*([^\s#]+)\s*\n\s+name:\s*['"]?([^'"\s#]+)['"]?/gu;
  for (const match of text.matchAll(pattern)) rows.push({ id: match[1], name: match[2] });
  return rows;
}

/** 造一个只够跑 entries.apply 的 mock ctx，并记录 disposer / warn。 */
function makeCtx() {
  const tools = [];
  const injections = [];
  const disposers = [];
  const warnings = [];
  const ctx = {
    tools: { register(definition) {
      tools.push(definition);
      return () => {};
    } },
    inject(deps, callback) {
      injections.push({ deps, callback });
      return () => {};
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return typeof dispose === 'function' ? dispose : () => {};
    },
    get: () => undefined,
    on: () => () => {},
    logger: {
      info() {},
      debug() {},
      warn(message) {
        warnings.push(String(message));
      },
    },
  };
  return { ctx, tools, injections, disposers, warnings };
}

test('八个组件行与入口、locale、exports、files 一一对应', () => {
  const rows = readPatchRows(patchText);
  assert.equal(rows.length, 8, 'cordis.patch.yml 应声明 8 个组件行');
  const expected = [
    ['dsh-session-enhance', 'dsh-session-enhance', copyEntry],
    ['dsh-session-enhance-share', 'dsh-session-enhance/share', shareEntry],
    ['dsh-session-enhance-retry', 'dsh-session-enhance/retry', retryEntry],
    ['dsh-session-enhance-offpeak', 'dsh-session-enhance/offpeak', offpeakEntry],
    ['dsh-session-enhance-sideask', 'dsh-session-enhance/sideask', sideaskEntry],
    ['dsh-session-enhance-memory', 'dsh-session-enhance/memory', memoryEntry],
    ['dsh-session-enhance-cua', 'dsh-session-enhance/cua', cuaEntry],
    ['dsh-session-enhance-timeout', 'dsh-session-enhance/timeout', timeoutEntry],
  ];
  assert.deepEqual(rows.map((row) => [row.id, row.name]), expected.map(([id, name]) => [id, name]));

  for (const [id, name, entry] of expected) {
    assert.equal(entry.name, name, `${id}: 入口导出 name 必须等于 Loader row name`);
    if (name === manifest.name) continue;
    const sub = name.slice(manifest.name.length + 1);
    assert.ok(existsSync(path.join(ROOT, sub, 'index.js')), `${name}: 缺 ${sub}/index.js`);
    assert.equal(manifest.exports[`./${sub}`], `./${sub}/index.js`, `${name}: exports 缺 ./${sub}`);
    assert.equal(
      manifest.exports[`./${sub}/locale/*.json`],
      `./${sub}/locale/*.json`,
      `${name}: exports 缺 ./${sub}/locale/*.json（组件标题会回落成裸 specifier）`,
    );
    assert.ok(
      (manifest.files ?? []).some((pattern) => pattern === `${sub}/**` || pattern === `${sub}/locale/*.json`),
      `${name}: files 未覆盖 ${sub}/（发布后缺组件文件）`,
    );
    for (const language of ['en', 'zh']) {
      const file = path.join(ROOT, sub, 'locale', `${language}.json`);
      assert.ok(existsSync(file), `${name}: 缺 ${sub}/locale/${language}.json`);
      const meta = JSON.parse(readFileSync(file, 'utf8')).meta;
      assert.ok(meta?.title?.trim(), `${name}: ${language} meta.title 不能为空`);
      assert.ok(meta?.description?.trim(), `${name}: ${language} meta.description 不能为空`);
    }
    const zhTitle = JSON.parse(readFileSync(path.join(ROOT, sub, 'locale', 'zh.json'), 'utf8')).meta.title;
    assert.match(zhTitle, /\p{Script=Han}/u, `${name}: 中文组件标题必须含汉字`);
  }
});

test('旧 memoryHygiene=false 兼容桥：主行仍接受并禁用内存巡检，告警一次且提示迁移', () => {
  assert.equal(readLegacyMemoryHygieneEnabled(), true, '测试前不应有残留注册');

  const main = makeCtx();
  const legacy = new copyEntry.Config({ memoryHygiene: false });
  copyEntry.apply(main.ctx, legacy);
  assert.equal(readLegacyMemoryHygieneEnabled(), false, '主行旧配置 memoryHygiene=false 必须传给内存组件');
  assert.equal(main.warnings.filter((line) => line.includes('memoryHygiene')).length, 1);
  assert.match(main.warnings.find((line) => line.includes('memoryHygiene')), /内存卸载/u);
  // 再次读取（下一轮巡检）不重复告警。
  assert.equal(readLegacyMemoryHygieneEnabled(), false);
  assert.equal(main.warnings.filter((line) => line.includes('memoryHygiene')).length, 1);

  const memory = makeCtx();
  memoryEntry.apply(memory.ctx);
  assert.equal(typeof readActiveMemoryHygieneDiagnostics(), 'object', '内存组件挂载后诊断读取器应可读');
  // 触发控制器注入，让 controller.snapshot() 读取 readEnabled()。
  const controllerInjection = memory.injections.find((entry) => entry.deps.join(',') === 'sessions,sessionProjectionCache,storageDomain');
  assert.ok(controllerInjection, '内存组件应注入 sessions/sessionProjectionCache/storageDomain');
  const cleanup = [];
  controllerInjection.callback({
    sessions: { list: () => [], get: () => undefined },
    sessionProjectionCache: { table: undefined },
    storageDomain: undefined,
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanup.push(dispose);
    },
  });
  const snapshot = readActiveMemoryHygieneDiagnostics();
  assert.equal(snapshot.active, true);
  assert.equal(snapshot.enabled, false, '旧配置 false 时内存组件的 readEnabled 必须为 false');

  for (const dispose of [...cleanup, ...memory.disposers, ...main.disposers].reverse()) {
    try { dispose(); } catch { /* 清理阶段忽略 */ }
  }
  assert.equal(readLegacyMemoryHygieneEnabled(), true, '卸载后兼容桥应清空');
  assert.equal(readActiveMemoryHygieneDiagnostics(), undefined, '卸载后诊断读取器应清空');
});

test('默认配置（未写 memoryHygiene）保持启用；新设置页不再暴露旧字段', () => {
  const main = makeCtx();
  copyEntry.apply(main.ctx, new copyEntry.Config({}));
  assert.equal(readLegacyMemoryHygieneEnabled(), true);
  assert.equal(main.warnings.filter((line) => line.includes('memoryHygiene')).length, 0);
  const clientSource = readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.equal(clientSource.includes('MEMORY_HYGIENE_FIELD'), false);
  assert.equal(clientSource.includes('plugin-config-session-enhance-memory-hygiene'), false);
  for (const dispose of [...main.disposers].reverse()) {
    try { dispose(); } catch { /* 清理阶段忽略 */ }
  }
});
