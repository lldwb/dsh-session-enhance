/**
 * 文档 ↔ 代码防漂移回归（2.3.1）。
 *
 * 来自反复踩到的教训：同一事实写在多处（`cordis.patch.yml` 组件行、README 组件表、
 * 组件 zh locale、Config 默认值、README 配置表、package.json 版本、CHANGELOG 顶部）
 * 迟早漂移，而且都不会在运行时报错。这里用一份可执行断言把当前版本的事实锁住。
 *
 * 覆盖：
 * 1. 组件行 ↔ README 组件表 ↔ 组件 zh locale 标题 ↔ 组件数量措辞；
 * 2. README 配置表默认值 ↔ Config schema（主行已列字段、电脑操作免确认两处、谷峰）；
 * 3. package.json version ↔ CHANGELOG 顶部版本；
 * 4. 复盘文档与可复用 CUA 回归探针（相对导入、无绝对路径、禁用反证 patch）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import * as mainEntry from '../index.js';
import * as cuaEntry from '../cua/index.js';
import * as offpeakEntry from '../offpeak/index.js';
import * as timeoutEntry from '../timeout/index.js';
import * as probeEntry from '../scripts/cua-approve-probe/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const changelog = readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const patchText = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');

/** 中文数量词（1–10），用于 README 的组件数措辞。 */
const CN_COUNT = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

/** 读 cordis.patch.yml 的 insert 行。 */
function readPatchRows(text) {
  const rows = [];
  const pattern = /-\s+id:\s*([^\s#]+)\s*\n\s+name:\s*['"]?([^'"\s#]+)['"]?/gu;
  for (const match of text.matchAll(pattern)) rows.push({ id: match[1], name: match[2] });
  return rows;
}

/** 取 README 中某个标题到下一个同等/更高级标题之间的文本。 */
function blockAfter(marker) {
  const start = readme.indexOf(marker);
  assert.notEqual(start, -1, `README 缺少标题/标记：${marker}`);
  const rest = readme.slice(start + marker.length);
  const nextHeading = rest.search(/\n#{2,3} /u);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

/** 解析 README 组件表：`| 显示名 | \`id\` | \`name\` | ... |`。 */
function readComponentTable() {
  const block = blockAfter('## 八个组件');
  const rows = [];
  for (const line of block.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 5 || cells[1] === '组件（界面显示名）' || /^-+$/u.test(cells[2] ?? '')) continue;
    const id = cells[2]?.match(/^`([^`]+)`$/u)?.[1];
    const name = cells[3]?.match(/^`([^`]+)`$/u)?.[1];
    if (id === undefined || name === undefined) continue;
    rows.push({ label: cells[1], id, name });
  }
  return rows;
}

/** 解析某个标题下的配置表（两列均为反引号包裹：字段 / 默认值）。 */
function readConfigTable(marker) {
  const block = blockAfter(marker);
  const rows = new Map();
  for (const line of block.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const key = /^`([^`]+)`$/u.exec(cells[1])?.[1];
    if (key === undefined) continue;
    rows.set(key, cells[2].replace(/^`|`$/gu, ''));
  }
  return rows;
}

/** 读取组件标题：主行来自包根 locale，子路径来自 `<sub>/locale`。 */
function zhTitleOf(name) {
  const localeFile = name === manifest.name
    ? path.join(ROOT, 'locale', 'zh.json')
    : path.join(ROOT, name.slice(manifest.name.length + 1), 'locale', 'zh.json');
  return JSON.parse(readFileSync(localeFile, 'utf8')).meta.title;
}

test('README 组件表与 cordis.patch.yml 组件行、组件 zh locale 标题一一对应', () => {
  const rows = readPatchRows(patchText);
  const table = readComponentTable();
  assert.equal(table.length, rows.length, `README 组件表有 ${table.length} 行，cordis.patch.yml 有 ${rows.length} 行`);
  const keyOf = (row) => `${row.id}|${row.name}`;
  assert.deepEqual(
    table.map(keyOf).sort(),
    rows.map(keyOf).sort(),
    'README 组件表与 cordis.patch.yml 的 (id, name) 集合必须一致',
  );
  for (const row of table) {
    assert.equal(row.label, zhTitleOf(row.name), `${row.id}: README 显示名必须等于组件 zh locale 的 meta.title`);
  }
});

test('README 的组件数量措辞与当前组件数一致，不残留旧数量', () => {
  const count = readPatchRows(patchText).length;
  const cn = CN_COUNT[count];
  assert.ok(cn !== undefined, `组件数 ${count} 超出测试的中文数字表`);
  assert.match(readme, new RegExp(`\\*\\*一个插件包，${cn}个可单独启停的组件\\*\\*`, 'u'));
  assert.ok(readme.includes(`## ${cn}个组件`), `README 应写「## ${cn}个组件」`);
  assert.ok(readme.includes(`能看到 ${count} 个组件`), `README 应写能看到 ${count} 个组件`);
  assert.ok(readme.includes(`${cn}个组件一共注册`), `README 应写「${cn}个组件一共注册」`);
  for (const stale of ['六个组件', '6 个组件', '六个可单独启停', '七个组件', '7 个组件', '七个可单独启停']) {
    assert.equal(readme.includes(stale), false, `README 残留旧组件数量措辞：${stale}`);
  }
});

test('README 配置表默认值与 Config schema 一致（主行、电脑操作免确认两处、谷峰）', () => {
  const defaultOf = (entry, key) => String(entry.Config.dict[key]?.meta?.default);

  // 主行：README 只列用户可配的 3 个字段；列表里的每个字段都必须与 schema 默认值一致。
  const mainTable = readConfigTable('### 「会话增强」行');
  for (const key of ['autoCompact', 'pruneRatio', 'compactRatio']) {
    assert.ok(mainTable.has(key), `主行配置表缺 ${key}`);
    assert.equal(mainTable.get(key), defaultOf(mainEntry, key), `主行 README 默认值与 Config 不一致：${key}`);
  }
  assert.equal(mainTable.size, 3, '主行配置表不应再列已迁移到独立组件的超时字段');

  const timeoutTable = readConfigTable('### 「超时配置」行');
  for (const key of ['streamFirstByteTimeoutMs', 'streamIdleTimeoutMs']) {
    assert.ok(timeoutTable.has(key), `超时配置行配置表缺 ${key}`);
    assert.equal(timeoutTable.get(key), defaultOf(timeoutEntry, key), `超时配置 README 默认值与 Config 不一致：${key}`);
  }

  // 电脑操作免确认：README 出现两处配置表，两处都必须列全 3 个字段且默认值一致。
  const cuaKeys = ['autoApproveApps', 'autoApproveSystemInput', 'autoAcknowledgeFirstUse'];
  for (const marker of ['## 电脑操作免确认（官方 CUA）', '### 「电脑操作免确认」行']) {
    const table = readConfigTable(marker);
    assert.deepEqual([...table.keys()].sort(), [...cuaKeys].sort(), `${marker} 应列全电脑操作免确认的 3 个字段`);
    for (const key of cuaKeys) {
      assert.equal(table.get(key), defaultOf(cuaEntry, key), `${marker} 的默认值与 Config 不一致：${key}`);
    }
  }

  // 谷峰：holidays 的默认值在 README 里用文字描述；其余 4 个字段直接对照 schema。
  const offpeakTable = readConfigTable('### 「谷峰插件」行');
  for (const key of ['peakWindows', 'timeZone', 'autoHolidays', 'defaultEnabled']) {
    assert.ok(offpeakTable.has(key), `谷峰配置表缺 ${key}`);
    assert.equal(offpeakTable.get(key), defaultOf(offpeakEntry, key), `谷峰 README 默认值与 Config 不一致：${key}`);
  }
  assert.ok(offpeakTable.has('holidays'), '谷峰配置表缺 holidays');
});

test('package.json 版本与 CHANGELOG 顶部版本一致', () => {
  const top = changelog.match(/^## (\d+\.\d+\.\d+)/mu);
  assert.ok(top, 'CHANGELOG 顶部应有 `## x.y.z` 版本标题');
  assert.equal(manifest.version, top[1], 'package.json version 必须等于 CHANGELOG 顶部版本');
});

test('复盘文档与可复用 CUA 回归探针随包存在，探针可移植且带禁用反证', () => {
  // 复盘文档
  const doc = 'docs/retrospective-2.3.0.md';
  assert.ok(existsSync(path.join(ROOT, doc)), `缺少复盘文档 ${doc}`);
  assert.ok(readFileSync(path.join(ROOT, doc), 'utf8').length > 2000, '复盘文档不应是空壳');
  assert.ok(readme.includes('docs/retrospective-2.3.0.md'), 'README 应指向复盘文档');
  const doc240 = 'docs/retrospective-2.4.0.md';
  assert.ok(existsSync(path.join(ROOT, doc240)), `缺少复盘文档 ${doc240}`);
  assert.ok(readFileSync(path.join(ROOT, doc240), 'utf8').length > 2000, '2.4.0 复盘文档不应是空壳');
  assert.ok(readme.includes('docs/retrospective-2.4.0.md'), 'README 应指向 2.4.0 复盘文档');
  const doc242 = 'docs/retrospective-2.4.2.md';
  assert.ok(existsSync(path.join(ROOT, doc242)), `缺少复盘文档 ${doc242}`);
  const body242 = readFileSync(path.join(ROOT, doc242), 'utf8');
  assert.ok(body242.length > 2000, '2.4.2 复盘文档不应是空壳');
  for (const anchor of ['agent/request-finish', 'inputTokens', '<recent-messages>', 'CONTEXT_WINDOW_EXCEEDED', '下一轮适配检查表']) {
    assert.ok(body242.includes(anchor), `2.4.2 复盘缺少锚点 ${anchor}`);
  }
  assert.ok(readme.includes('docs/retrospective-2.4.2.md'), 'README 应指向 2.4.2 复盘文档');
  assert.ok(readme.includes('scripts/cua-approve-probe'), 'README 开发说明应提及可复用探针');

  // 探针文件齐全
  const probeDir = path.join(ROOT, 'scripts', 'cua-approve-probe');
  for (const file of [
    'package.json', 'cordis.patch.yml', 'index.js', 'disable-row.yml', 'README.md',
    'locale/en.json', 'locale/zh.json',
  ]) {
    assert.ok(existsSync(path.join(probeDir, file)), `探针缺少 ${file}`);
  }
  const probe = JSON.parse(readFileSync(path.join(probeDir, 'package.json'), 'utf8'));
  assert.equal(probe.name, 'dsh-cua-approve-probe');
  assert.equal(probe.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(probeEntry.name, 'dsh-cua-approve-probe');
  assert.deepEqual(probeEntry.inject, ['tools', 'userQuestions']);

  // 探针必须用相对路径导入共享诊断模块，不能写死本机绝对路径或 file:// 路径。
  const source = readFileSync(path.join(probeDir, 'index.js'), 'utf8');
  assert.ok(source.includes("from '../../lib/cua-auto-approve.mjs'"), '探针应相对导入 ../../lib/cua-auto-approve.mjs');
  assert.equal(source.includes('file://'), false, '探针不应使用 file:// 绝对导入');
  assert.equal(/[A-Za-z]:[\\/]/.test(source), false, '探针不应包含盘符绝对路径');
  assert.ok(existsSync(path.resolve(probeDir, '../../lib/cua-auto-approve.mjs')));

  // 探针用例覆盖官方三类 + 非 CUA 三类（generic / other-approval / model-impersonation）。
  for (const anchor of [
    "id: 'cua-app-access'", "id: 'cua-system-input'", "id: 'cua-first-use'",
    "'probe-other-approval'", "'model-impersonation'", 'fallback-human-ui', 'fallback-ok',
    'probe_cua_confirm', 'readActiveCuaAutoApproveDiagnostics',
  ]) {
    assert.ok(source.includes(anchor), `探针缺少锚点：${anchor}`);
  }

  // 禁用反证 patch 必须精确禁用组件行。
  const disable = readFileSync(path.join(probeDir, 'disable-row.yml'), 'utf8');
  assert.match(disable, /- id:\s*dsh-session-enhance-cua\s*\n\s+disabled:\s*true/u);
});
