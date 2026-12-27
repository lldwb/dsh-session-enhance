/**
 * 独立组件行配置卡片回归（2026-12-28）。
 *
 * DSH 随附客户端没有按 schema 自动生成配置页的消费者：子组件行即使声明了 volatile
 * `Config`，不注册 `plugins.row.config` 就不会出现「配置」按钮。本文件锁住：
 *
 * 1. `电脑操作免确认` / `谷峰插件` 两张卡片真的渲染字段并能写回对应字段名；
 * 2. `apply` 为 main / timeout / cua / offpeak 注册正确的槽位与命名空间；
 * 3. Host 各组件入口 `Config` 的每个字段都在客户端配置卡片里有落点；
 * 4. en/zh 词典键集一致（含新增 settings.cua.* / settings.offpeak.*）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const ROOT = new URL('..', import.meta.url);

let clientBundlePromise;

/** 载入手写 client bundle（带可用的 SettingsFormModel 替身，便于调用 apply）。 */
function loadClientBundle() {
  if (clientBundlePromise !== undefined) return clientBundlePromise;
  clientBundlePromise = (async () => {
    const captured = { definition: null };
    globalThis.window = {
      __ModuleLoader__: {
        load(definition) {
          captured.definition = definition;
        },
      },
    };
    await import(new URL('../client.js', import.meta.url).href);
    assert.ok(captured.definition, 'client.js 必须调用 window.__ModuleLoader__.load');

    const jsxRuntime = {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
    };

    class FakeSettingsFormModel {
      constructor(scope, specs) {
        this.scope = scope;
        this.specs = specs;
      }
      bind(project) {
        return { getSnapshot: () => project() };
      }
      shell() {
        return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false };
      }
      field() {
        return { text: '', overridden: false, invalid: false };
      }
      actions() {
        return { edit() {}, resetField() {}, save() {}, discard() {} };
      }
      dispose() {}
    }

    const primitiveCache = new Map();
    const primitives = new Proxy(
      {},
      {
        get(_target, key) {
          if (key === 'SettingsFormModel') return FakeSettingsFormModel;
          if (typeof key !== 'string') return undefined;
          if (!primitiveCache.has(key)) {
            const component = function Placeholder() {
              return null;
            };
            component.displayName = key;
            primitiveCache.set(key, component);
          }
          return primitiveCache.get(key);
        },
      },
    );

    return captured.definition.factory((specifier) => {
      if (specifier === 'react/jsx-runtime') return jsxRuntime;
      if (specifier === 'react') {
        return {
          createElement: jsxRuntime.jsx,
          useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
          useEffect: () => {},
          useMemo: (factory) => factory(),
          useRef: (value) => ({ current: value }),
        };
      }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
      throw new Error(`client-modules: require("${specifier}") missed the module table`);
    });
  })();
  return clientBundlePromise;
}

/** 深度遍历 jsx 树。 */
function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== 'object') return;
  visit(node);
  walk(node.props?.children, visit);
}

/** 造一个带 configForms 的 mock ctx，记录槽位 / 命名空间。 */
function makeApplyCtx() {
  const state = {
    registrations: [],
    whileServed: [],
    get: [],
    dictionaries: {},
    effectLabels: [],
  };
  const configForms = {
    get(namespace) {
      state.get.push(namespace);
      return { namespace };
    },
    whileServed(namespaces, register) {
      state.whileServed.push([...namespaces]);
      return register(new Set(namespaces));
    },
  };
  const ctx = {
    connection: undefined,
    remote: undefined,
    configForms,
    locale: {
      bind: () => (key) => key,
      register: (namespace, dictionaries) => {
        state.dictionaries = { namespace, ...dictionaries };
        return () => {};
      },
    },
    slots: {
      inject: (_name, callback) => callback(),
      register: (entry, component) => {
        const handle = { entry, component };
        state.registrations.push(handle);
        return handle;
      },
    },
    effect: (factory, label) => {
      state.effectLabels.push(label);
      const disposer = factory();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    inject: [],
  };
  return { ctx, state };
}

function makeCardState(overrides = {}) {
  const field = (text) => ({ text, overridden: false, invalid: false });
  return {
    available: true,
    writable: true,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    autoApproveApps: field('true'),
    autoApproveSystemInput: field('true'),
    autoAcknowledgeFirstUse: field('true'),
    peakWindows: field('09:00-12:00,14:00-18:00'),
    timeZone: field('Asia/Shanghai'),
    holidays: field('2026-01-01'),
    autoHolidays: field('true'),
    defaultEnabled: field('false'),
    ...overrides,
  };
}

test('导出面：三张组件行卡片与字符串字段规格可用', async () => {
  const bundle = await loadClientBundle();
  for (const name of ['TimeoutSettingsCard', 'CuaSettingsCard', 'OffpeakSettingsCard', 'settingsStringField']) {
    assert.equal(typeof bundle[name], 'function', `缺少导出 ${name}`);
  }
});

test('settingsStringField：默认 trim + 拒空；allowEmpty 时空串是合法值', async () => {
  const bundle = await loadClientBundle();
  const strict = bundle.settingsStringField('peakWindows');
  assert.equal(strict.format(' x '), ' x ');
  assert.equal(strict.format(undefined), '');
  assert.deepEqual(strict.parse(' 09:00-12:00 '), { kind: 'set', value: '09:00-12:00' });
  assert.equal(strict.parse(''), undefined);
  assert.equal(strict.parse('   '), undefined);

  const allowEmpty = bundle.settingsStringField('holidays', { allowEmpty: true });
  assert.deepEqual(allowEmpty.parse(''), { kind: 'set', value: '' });
  assert.deepEqual(allowEmpty.parse(' 2026-01-01 '), { kind: 'set', value: '2026-01-01' });
});

test('CuaSettingsCard：三个开关、标签与写回字段一致；summary 有文案', async () => {
  const bundle = await loadClientBundle();
  const state = makeCardState();
  const edited = [];
  const t = (key) => key;
  const tree = bundle.CuaSettingsCard({
    view: 'page',
    t,
    useCuaSettingsCard: (selector) => selector(state),
    save() {},
    discard() {},
    edit: (field, text) => edited.push([field, text]),
    resetField() {},
  });
  const nodes = [];
  walk(tree, (node) => nodes.push(node));

  for (const field of ['autoApproveApps', 'autoApproveSystemInput', 'autoAcknowledgeFirstUse']) {
    const row = nodes.find((node) => node.props?.id === `plugin-config-session-enhance-${field}`);
    assert.ok(row, `应渲染 ${field} 开关行`);
    assert.equal(row.props.label, `settings.cua.${field === 'autoApproveApps' ? 'apps' : field === 'autoApproveSystemInput' ? 'systemInput' : 'firstUse'}`);
    row.props.onEdit(false);
    assert.deepEqual(edited.at(-1), [field, 'false']);
  }
  assert.equal(
    bundle.CuaSettingsCard({
      view: 'summary',
      t,
      useCuaSettingsCard: (selector) => selector(state),
    }),
    'settings.cuaSummary',
  );
});

test('OffpeakSettingsCard：五个字段、holidays 多行文本框与开关写回字段一致', async () => {
  const bundle = await loadClientBundle();
  const state = makeCardState();
  const edited = [];
  const t = (key) => key;
  const tree = bundle.OffpeakSettingsCard({
    view: 'page',
    t,
    useOffpeakSettingsCard: (selector) => selector(state),
    save() {},
    discard() {},
    edit: (field, text) => edited.push([field, text]),
    resetField() {},
  });
  const nodes = [];
  walk(tree, (node) => nodes.push(node));

  for (const [field, label] of [
    ['peakWindows', 'settings.offpeak.peakWindows'],
    ['timeZone', 'settings.offpeak.timeZone'],
  ]) {
    const input = nodes.find((node) => node.props?.id === `plugin-config-session-enhance-offpeak-${field === 'peakWindows' ? 'peak-windows' : 'time-zone'}`);
    assert.ok(input, `应渲染 ${field} 输入框`);
    assert.equal(input.props.label, label);
    input.props.onEdit(' value ');
    assert.deepEqual(edited.at(-1), [field, ' value ']);
  }

  const holidays = nodes.find((node) => node.props?.id === 'plugin-config-session-enhance-offpeak-holidays');
  assert.ok(holidays, '应渲染 holidays 多行文本框');
  assert.equal(holidays.props.text, '2026-01-01');
  holidays.props.onEdit('');
  assert.deepEqual(edited.at(-1), ['holidays', '']);

  for (const field of ['autoHolidays', 'defaultEnabled']) {
    const row = nodes.find((node) => node.props?.id === `plugin-config-session-enhance-${field}`);
    assert.ok(row, `应渲染 ${field} 开关行`);
    row.props.onEdit(true);
    assert.deepEqual(edited.at(-1), [field, 'true']);
  }
  assert.equal(
    bundle.OffpeakSettingsCard({
      view: 'summary',
      t,
      useOffpeakSettingsCard: (selector) => selector(state),
    }),
    'settings.offpeakSummary',
  );
});

test('apply：为 main / timeout / cua / offpeak 注册配置槽位与命名空间', async () => {
  const bundle = await loadClientBundle();
  const { ctx, state } = makeApplyCtx();
  bundle.apply(ctx);

  assert.ok(state.whileServed.some((list) => list.includes('dsh-session-enhance')), '主行命名空间');
  for (const [rowId, slotKey, hookName, componentName] of [
    ['dsh-session-enhance-timeout', 'dsh-session-enhance#dsh-session-enhance-timeout', 'timeoutSettingsCard', 'TimeoutSettingsCard'],
    ['dsh-session-enhance-cua', 'dsh-session-enhance#dsh-session-enhance-cua', 'cuaSettingsCard', 'CuaSettingsCard'],
    ['dsh-session-enhance-offpeak', 'dsh-session-enhance#dsh-session-enhance-offpeak', 'offpeakSettingsCard', 'OffpeakSettingsCard'],
  ]) {
    assert.ok(state.whileServed.some((list) => list.includes(rowId)), `应监听命名空间 ${rowId}`);
    const contribution = state.registrations.find((item) => item.entry.name === 'plugins.row.config' && item.entry.key === slotKey);
    assert.ok(contribution, `应注册 plugins.row.config ${slotKey}`);
    assert.equal(contribution.component, bundle[componentName]);
    const injected = contribution.entry.inject();
    assert.equal(typeof injected.hooks[hookName]?.getSnapshot, 'function', `inject 应提供 hooks.${hookName}`);
  }
  assert.ok(
    state.registrations.some((item) => item.entry.name === 'plugins.bundle.config' && item.entry.key === 'dsh-session-enhance'),
    '主行配置仍走 plugins.bundle.config',
  );
  assert.ok(!state.registrations.some((item) => item.entry.name === 'plugins.item'), '不使用已被官方占用的 plugins.item');
});

test('Host Config 的每个字段都在客户端配置卡片里有对应字符串（防漏 UI）', async () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  for (const [entry, fields] of [
    ['timeout/index.js', ['streamFirstByteTimeoutMs', 'streamIdleTimeoutMs']],
    ['cua/index.js', ['autoApproveApps', 'autoApproveSystemInput', 'autoAcknowledgeFirstUse']],
    ['offpeak/index.js', ['peakWindows', 'timeZone', 'holidays', 'autoHolidays', 'defaultEnabled']],
  ]) {
    const hostSource = readFileSync(new URL(`../${entry}`, import.meta.url), 'utf8');
    for (const field of fields) {
      assert.ok(hostSource.includes(`${field}:`), `${entry} 应声明字段 ${field}`);
      assert.ok(source.includes(`'${field}'`), `client.js 应引用字段 ${field}（否则没有配置 UI）`);
    }
  }
});

test('词典：en/zh 键集完全一致，超时标题已移除，新增 cua / offpeak 配置词条齐全', async () => {
  const bundle = await loadClientBundle();
  const { ctx, state } = makeApplyCtx();
  bundle.apply(ctx);
  const { zh, en } = state.dictionaries;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'en/zh 键集必须完全一致');
  assert.equal('settings.timeoutsTitle' in zh, false, '超时行配置页不再重复标题');
  assert.equal('settings.timeoutsTitle' in en, false);
  for (const key of [
    'settings.cuaSummary', 'settings.cua.apps', 'settings.cua.appsHint',
    'settings.cua.systemInput', 'settings.cua.systemInputHint',
    'settings.cua.firstUse', 'settings.cua.firstUseHint',
    'settings.offpeakSummary', 'settings.offpeak.peakWindows', 'settings.offpeak.peakWindowsHint',
    'settings.offpeak.peakWindowsInvalid', 'settings.offpeak.timeZone', 'settings.offpeak.timeZoneHint',
    'settings.offpeak.timeZoneInvalid', 'settings.offpeak.holidays', 'settings.offpeak.holidaysHint',
    'settings.offpeak.autoHolidays', 'settings.offpeak.autoHolidaysHint',
    'settings.offpeak.defaultEnabled', 'settings.offpeak.defaultEnabledHint',
  ]) {
    assert.ok(zh[key]?.trim(), `zh 缺 ${key}`);
    assert.ok(en[key]?.trim(), `en 缺 ${key}`);
  }
});
