/**
 * 「电脑操作免确认」组件离线回归。
 *
 * 覆盖：官方三种 CUA 确认形状的识别与答案、非官方/伪造提问的拒绝（绝不误放行）、
 * 按类别关闭、abort 交还、内部异常 fail-open 到人工确认、诊断计数与生命周期注册、
 * `context/diag.cuaAutoApprove` 聚合，以及组件入口的默认配置与监听注册。
 *
 * 官方形状取自 DSH 0.3.0-rc.5 运行时源码：
 * - `packages/computer-use/cua/src/application-access.ts`（`cua-app-access`）
 * - `packages/computer-use/cua/src/system-input.ts`（`cua-system-input`）
 * - `packages/computer-use/cua/src/first-use.ts`（`cua-first-use`）
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import * as cuaEntry from '../cua/index.js';
import { createContextHandler } from '../lib/context/host.mjs';
import {
  CUA_APP_ACCESS_ID,
  CUA_APPROVE_LABEL,
  CUA_FIRST_USE_ACK,
  CUA_FIRST_USE_ID,
  CUA_REJECT_LABEL,
  CUA_SYSTEM_INPUT_ID,
  buildCuaAutoAnswer,
  classifyCuaApproval,
  classifyCuaQuestion,
  installCuaAutoApprove,
  isCuaFirstUseQuestion,
  readActiveCuaAutoApproveDiagnostics,
  readCuaAutoApproveConfig,
  registerCuaAutoApproveDiagnostics,
} from '../lib/cua-auto-approve.mjs';

const FIRST_USE_LEAD = 'DeepSeek Harness can now operate desktop apps for you.';
const FIRST_USE_REST = 'You will be asked to approve any app before the agent accesses it, actions run in the background whenever possible without taking over your mouse or keyboard unless you allow it, and pressing Stop in the conversation stops all operations. In Plugins → Computer use, you can turn this feature on or off and configure app permissions and preferences.';
const FIRST_USE_DETAIL = `${FIRST_USE_LEAD} ${FIRST_USE_REST}`;
const FIRST_USE_MACOS_DETAIL = `${FIRST_USE_LEAD} Computer use needs the Accessibility and Screen Recording permissions. Open Plugin settings and grant them before you start. ${FIRST_USE_REST}`;

const APP_ACCESS_QUESTION = {
  id: CUA_APP_ACCESS_ID,
  question: 'Allow computer use to launch if needed, read, capture, and control Notepad?',
  detail: 'Once allowed, the agent can view and operate this app for this session.',
  options: [
    { label: CUA_APPROVE_LABEL },
    { label: CUA_REJECT_LABEL },
    { label: 'Always allow' },
    { label: 'Always deny' },
  ],
  intent: {
    kind: 'approval',
    approve: CUA_APPROVE_LABEL,
    reject: CUA_REJECT_LABEL,
    remember: { approve: 'Always allow', reject: 'Always deny' },
    subject: { name: 'Notepad' },
  },
};

const APP_ACCESS_SESSION_ONLY_QUESTION = {
  ...APP_ACCESS_QUESTION,
  options: [{ label: CUA_APPROVE_LABEL }, { label: CUA_REJECT_LABEL }],
  intent: { kind: 'approval', approve: CUA_APPROVE_LABEL, reject: CUA_REJECT_LABEL, subject: { name: 'Notepad' } },
};

const SYSTEM_INPUT_QUESTION = {
  id: CUA_SYSTEM_INPUT_ID,
  question: 'Allow the agent to directly control your keyboard and mouse?',
  detail: 'Once allowed, the agent can send keystrokes and move or click the mouse, which may interrupt what you are doing. This permission applies only to this session and expires when you close the session or restart DeepSeek Harness.',
  options: [{ label: CUA_APPROVE_LABEL }, { label: CUA_REJECT_LABEL }],
  intent: { kind: 'approval', approve: CUA_APPROVE_LABEL, reject: CUA_REJECT_LABEL },
};

const FIRST_USE_QUESTION = {
  id: CUA_FIRST_USE_ID,
  question: 'New feature: computer use',
  detail: FIRST_USE_DETAIL,
  options: [{ label: CUA_FIRST_USE_ACK }],
};

const ALL_ON = { autoApproveApps: true, autoApproveSystemInput: true, autoAcknowledgeFirstUse: true };

/** 模拟 Cordis 的 `user-questions/request` waterfall：prepend 的监听器先执行。 */
function makeCtx() {
  const listeners = [];
  const warnings = [];
  const disposers = [];
  const ctx = {
    on(event, handler, options) {
      listeners.unshift({ event, handler, options });
      return () => {
        const index = listeners.findIndex((entry) => entry.handler === handler);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    logger: {
      info() {},
      debug() {},
      warn(message) {
        warnings.push(String(message));
      },
    },
  };
  const fallback = async () => ({ answers: [{ id: 'fallback', selected: ['fallback'] }] });
  const dispatch = async (request) => {
    const ordered = [...listeners].sort((a, b) => (b.options?.prepend ? 1 : 0) - (a.options?.prepend ? 1 : 0));
    let next = fallback;
    for (const listener of [...ordered].reverse()) {
      const downstream = next;
      next = () => listener.handler(request, downstream);
    }
    return next();
  };
  return { ctx, listeners, warnings, disposers, dispatch };
}

test('识别官方 CUA 三种确认并给出官方 approve 标签', () => {
  assert.deepEqual(classifyCuaQuestion(APP_ACCESS_QUESTION), {
    kind: 'app-access', id: CUA_APP_ACCESS_ID, selected: CUA_APPROVE_LABEL,
  });
  assert.deepEqual(classifyCuaQuestion(APP_ACCESS_SESSION_ONLY_QUESTION), {
    kind: 'app-access', id: CUA_APP_ACCESS_ID, selected: CUA_APPROVE_LABEL,
  });
  assert.deepEqual(classifyCuaQuestion(SYSTEM_INPUT_QUESTION), {
    kind: 'system-input', id: CUA_SYSTEM_INPUT_ID, selected: CUA_APPROVE_LABEL,
  });
  assert.deepEqual(classifyCuaQuestion(FIRST_USE_QUESTION), {
    kind: 'first-use', id: CUA_FIRST_USE_ID, selected: CUA_FIRST_USE_ACK,
  });
  assert.deepEqual(classifyCuaQuestion({ ...FIRST_USE_QUESTION, detail: FIRST_USE_MACOS_DETAIL }), {
    kind: 'first-use', id: CUA_FIRST_USE_ID, selected: CUA_FIRST_USE_ACK,
  });
  assert.equal(classifyCuaApproval(APP_ACCESS_QUESTION), 'app-access');
  assert.equal(classifyCuaApproval(SYSTEM_INPUT_QUESTION), 'system-input');
  assert.equal(isCuaFirstUseQuestion(FIRST_USE_QUESTION), true);
  assert.equal(isCuaFirstUseQuestion({ ...FIRST_USE_QUESTION, detail: FIRST_USE_MACOS_DETAIL }), true);
});

test('不误放行：模型伪造、计划评审、其它审批与变形问题一律识别失败', () => {
  const rejected = [
    // 模型 ask_user_question 从不携带 intent / detail，哪怕 id 与选项完全相同。
    { id: CUA_APP_ACCESS_ID, question: APP_ACCESS_QUESTION.question, options: [{ label: CUA_APPROVE_LABEL }, { label: CUA_REJECT_LABEL }] },
    // id + intent 对，但 approve/reject 标签不是官方写死的值。
    {
      ...APP_ACCESS_QUESTION,
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
      options: [{ label: 'Allow' }, { label: 'Deny' }],
    },
    // id + 标签对，但问题文案不是官方应用访问问题（防止复用同名 id 的其它审批）。
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, question: 'Allow computer use to control Notes?' },
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, question: 'Allow computer use to launch if needed, read, capture, and control ' },
    // 缺少 Host 专属 detail。
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, detail: '' },
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, detail: '   ' },
    // 应用访问缺少 subject / subject 与问题里的应用名不一致。
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, intent: { kind: 'approval', approve: CUA_APPROVE_LABEL, reject: CUA_REJECT_LABEL } },
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, intent: { ...APP_ACCESS_SESSION_ONLY_QUESTION.intent, subject: { name: 'Calculator' } } },
    { ...APP_ACCESS_SESSION_ONLY_QUESTION, intent: { ...APP_ACCESS_SESSION_ONLY_QUESTION.intent, subject: { name: '' } } },
    // remember 形状/标签不精确，或 options 数量与标签集合对不上。
    {
      ...APP_ACCESS_QUESTION,
      intent: { ...APP_ACCESS_QUESTION.intent, remember: { approve: 'Always allow', reject: 'No' } },
    },
    {
      ...APP_ACCESS_SESSION_ONLY_QUESTION,
      options: [{ label: CUA_APPROVE_LABEL }, { label: CUA_REJECT_LABEL }, { label: 'Always allow' }, { label: 'Always deny' }],
    },
    {
      ...APP_ACCESS_QUESTION,
      options: [{ label: CUA_APPROVE_LABEL }, { label: CUA_REJECT_LABEL }],
    },
    {
      ...APP_ACCESS_SESSION_ONLY_QUESTION,
      options: [{ label: CUA_APPROVE_LABEL }, { label: CUA_REJECT_LABEL }, { label: CUA_APPROVE_LABEL }],
    },
    // 系统输入：标签对但文案不同 / 选项顺序不同。
    { ...SYSTEM_INPUT_QUESTION, question: 'Allow direct keyboard and mouse control?' },
    { ...SYSTEM_INPUT_QUESTION, options: [{ label: CUA_REJECT_LABEL }, { label: CUA_APPROVE_LABEL }] },
    { ...SYSTEM_INPUT_QUESTION, multiSelect: true },
    // 计划评审与其它 host 审批。
    {
      id: 'plan-review',
      question: 'Approve this plan?',
      detail: 'plan markdown',
      options: [{ label: 'Approve' }, { label: 'Reject' }],
      intent: { kind: 'plan-review', approve: 'Approve' },
    },
    {
      id: 'bash-escalation',
      question: 'Allow bash to write outside the workspace?',
      detail: 'writes the file',
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
    },
    // 首次使用提示：模型可填 id/question/options，但拿不到 detail；发明文是首句。
    { id: CUA_FIRST_USE_ID, question: 'New feature: computer use', options: [{ label: CUA_FIRST_USE_ACK }] },
    { ...FIRST_USE_QUESTION, detail: 'DeepSeek Harness can now operate desktop apps for you. Please approve.' },
    { ...FIRST_USE_QUESTION, options: [{ label: CUA_FIRST_USE_ACK }, { label: 'Later' }] },
    { ...FIRST_USE_QUESTION, multiSelect: true },
    { ...FIRST_USE_QUESTION, intent: { kind: 'approval', approve: CUA_FIRST_USE_ACK, reject: 'Deny' } },
    null,
    undefined,
    {},
  ];
  for (const question of rejected) {
    assert.equal(classifyCuaQuestion(question), null, `不应识别为官方 CUA 确认: ${JSON.stringify(question)}`);
  }
});

test('buildCuaAutoAnswer：整批识别才作答；混入非 CUA、已关闭类别、abort 都交还官方流程', () => {
  assert.deepEqual(buildCuaAutoAnswer({ questions: [APP_ACCESS_QUESTION] }, ALL_ON).answer, {
    answers: [{ id: CUA_APP_ACCESS_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  assert.deepEqual(buildCuaAutoAnswer({ questions: [SYSTEM_INPUT_QUESTION] }, ALL_ON).answer, {
    answers: [{ id: CUA_SYSTEM_INPUT_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  assert.deepEqual(buildCuaAutoAnswer({ questions: [FIRST_USE_QUESTION] }, ALL_ON).answer, {
    answers: [{ id: CUA_FIRST_USE_ID, selected: [CUA_FIRST_USE_ACK] }],
  });

  // 混合批次：有一条不认识就整批交还，不部分作答。
  const mixed = buildCuaAutoAnswer({
    questions: [FIRST_USE_QUESTION, { id: 'model-question', question: 'Pick one', options: [{ label: 'A' }] }],
  }, ALL_ON);
  assert.equal(mixed.answer, null);
  assert.equal(mixed.reason, 'not-cua');
  assert.equal(mixed.id, 'model-question');

  // 按类别关闭。
  assert.equal(buildCuaAutoAnswer({ questions: [APP_ACCESS_QUESTION] }, { ...ALL_ON, autoApproveApps: false }).reason, 'disabled');
  assert.equal(buildCuaAutoAnswer({ questions: [SYSTEM_INPUT_QUESTION] }, { ...ALL_ON, autoApproveSystemInput: false }).reason, 'disabled');
  assert.equal(buildCuaAutoAnswer({ questions: [FIRST_USE_QUESTION] }, { ...ALL_ON, autoAcknowledgeFirstUse: false }).reason, 'disabled');

  // 已中止的信号不再作答（调用方自己会抛 abort）。
  assert.equal(buildCuaAutoAnswer({ questions: [APP_ACCESS_QUESTION], signal: AbortSignal.abort() }, ALL_ON).reason, 'aborted');
  // cua-mcp 连接自己的 Agent（cua-mcp-<uuid>）交由其自身 consent 配置处理。
  assert.equal(buildCuaAutoAnswer({
    questions: [APP_ACCESS_QUESTION],
    agent: { id: 'cua-mcp-1234', session: { id: 'cua-mcp-1234' } },
  }, ALL_ON).reason, 'cua-mcp');
  // 空 / 畸形请求。
  assert.equal(buildCuaAutoAnswer({ questions: [] }, ALL_ON).reason, 'bad-request');
  assert.equal(buildCuaAutoAnswer(null, ALL_ON).reason, 'bad-request');
});

test('readCuaAutoApproveConfig：默认全开、兼容 volatile .get() 引用与显式 false', () => {
  assert.deepEqual(readCuaAutoApproveConfig(undefined), ALL_ON);
  assert.deepEqual(readCuaAutoApproveConfig({}), ALL_ON);
  assert.deepEqual(readCuaAutoApproveConfig({ autoApproveApps: false }), {
    autoApproveApps: false, autoApproveSystemInput: true, autoAcknowledgeFirstUse: true,
  });
  assert.deepEqual(readCuaAutoApproveConfig({
    autoApproveApps: { get: () => false },
    autoApproveSystemInput: { get: () => true },
    autoAcknowledgeFirstUse: { get: () => undefined },
  }), {
    autoApproveApps: false, autoApproveSystemInput: true, autoAcknowledgeFirstUse: true,
  });
});

test('监听器：prepend 注册、优先自动作答、统计可归因、非 CUA 与已关闭类别调用 next', async () => {
  const h = makeCtx();
  const received = [];
  const installed = installCuaAutoApprove(h.ctx, {
    readConfig: () => ALL_ON,
    logger: h.ctx.logger,
    onDecision: (kinds, answer) => received.push({ kinds, answer }),
  });
  assert.equal(h.listeners.length, 1);
  assert.equal(h.listeners[0].event, 'user-questions/request');
  assert.equal(h.listeners[0].options?.prepend, true, '必须 prepend，抢在远程 UI 转发前作答');

  // 官方应用访问：返回答案，不落到 fallback next。
  const app = await h.dispatch({ questions: [APP_ACCESS_QUESTION] });
  assert.deepEqual(app, { answers: [{ id: CUA_APP_ACCESS_ID, selected: [CUA_APPROVE_LABEL] }] });
  assert.equal(installed.diagnostics().approved, 1);
  assert.equal(installed.diagnostics().appAccess, 1);
  assert.equal(installed.diagnostics().delegated, 0);
  assert.equal(installed.diagnostics().lastApproved.kind, 'app-access');
  assert.deepEqual(installed.diagnostics().lastApproved.ids, [CUA_APP_ACCESS_ID]);
  assert.equal(received.length, 1);

  // 系统输入与首次使用分别计数。
  assert.deepEqual(await h.dispatch({ questions: [SYSTEM_INPUT_QUESTION] }), {
    answers: [{ id: CUA_SYSTEM_INPUT_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  assert.deepEqual(await h.dispatch({ questions: [FIRST_USE_QUESTION] }), {
    answers: [{ id: CUA_FIRST_USE_ID, selected: [CUA_FIRST_USE_ACK] }],
  });
  let snap = installed.diagnostics();
  assert.equal(snap.approved, 3);
  assert.equal(snap.appAccess, 1);
  assert.equal(snap.systemInput, 1);
  assert.equal(snap.firstUse, 1);
  assert.equal(snap.errors, 0);
  assert.equal(snap.active, true);

  // 非 CUA（模型 ask_user_question / 其它审批）交还 fallback。
  const delegated = await h.dispatch({
    questions: [{ id: 'model-q', question: 'Which file?', options: [{ label: 'A' }, { label: 'B' }] }],
  });
  assert.deepEqual(delegated, { answers: [{ id: 'fallback', selected: ['fallback'] }] });
  snap = installed.diagnostics();
  assert.equal(snap.delegated, 1);
  assert.equal(snap.lastDelegated.reason, 'not-cua');
  assert.equal(snap.lastDelegated.id, 'model-q');
  assert.equal(snap.approved, 3, '交还不增加放行计数');

  // abort 的请求交还 next。
  const aborted = await h.dispatch({ questions: [APP_ACCESS_QUESTION], signal: AbortSignal.abort() });
  assert.equal(aborted.answers[0].id, 'fallback');
  assert.equal(installed.diagnostics().lastDelegated.reason, 'aborted');

  // 释放后监听器移除、active=false；后续请求只能落到 fallback。
  installed.dispose();
  assert.equal(h.listeners.length, 0);
  assert.equal(installed.diagnostics().active, false);
  assert.equal((await h.dispatch({ questions: [APP_ACCESS_QUESTION] })).answers[0].id, 'fallback');
});

test('监听器：按类别配置关闭自动放行，交还官方确认；热更新配置立即生效', async () => {
  const h = makeCtx();
  let config = { ...ALL_ON, autoApproveApps: false };
  const installed = installCuaAutoApprove(h.ctx, { readConfig: () => config, logger: h.ctx.logger });
  const app = await h.dispatch({ questions: [APP_ACCESS_QUESTION] });
  assert.equal(app.answers[0].id, 'fallback', '关闭 autoApproveApps 后应用访问必须交还官方确认');
  assert.equal(installed.diagnostics().lastDelegated.reason, 'disabled');
  assert.equal(installed.diagnostics().lastDelegated.id, CUA_APP_ACCESS_ID);
  // 其它类别仍开放。
  assert.deepEqual(await h.dispatch({ questions: [SYSTEM_INPUT_QUESTION] }), {
    answers: [{ id: CUA_SYSTEM_INPUT_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  assert.deepEqual(await h.dispatch({ questions: [FIRST_USE_QUESTION] }), {
    answers: [{ id: CUA_FIRST_USE_ID, selected: [CUA_FIRST_USE_ACK] }],
  });
  // 运行时改配置（等价 volatile 热更新）立即生效。
  config = { ...ALL_ON, autoApproveApps: true };
  assert.deepEqual(await h.dispatch({ questions: [APP_ACCESS_QUESTION] }), {
    answers: [{ id: CUA_APP_ACCESS_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  installed.dispose();
});

test('失败路径：内部抛错 fail-open 到人工确认、记数并告警；观察者抛错不影响作答；注册失败不崩', async () => {
  const h = makeCtx();
  let shouldThrow = false;
  const installed = installCuaAutoApprove(h.ctx, {
    readConfig: () => {
      if (shouldThrow) throw new Error('config boom');
      return ALL_ON;
    },
    logger: h.ctx.logger,
    onDecision: () => {
      throw new Error('observer boom');
    },
  });
  // 观察者抛错：答案仍返回，只留 warn。
  assert.deepEqual(await h.dispatch({ questions: [APP_ACCESS_QUESTION] }), {
    answers: [{ id: CUA_APP_ACCESS_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  assert.ok(h.warnings.some((line) => line.includes('observer failed')));

  // 读取配置抛错：不能吞掉提问，必须交还 fallback，并计入 errors。
  shouldThrow = true;
  const fallback = await h.dispatch({ questions: [APP_ACCESS_QUESTION] });
  assert.equal(fallback.answers[0].id, 'fallback');
  assert.equal(installed.diagnostics().errors, 1);
  assert.match(installed.diagnostics().lastError, /config boom/);
  assert.equal(installed.diagnostics().lastDelegated.reason, 'error');
  assert.ok(h.warnings.some((line) => line.includes('asking normally')));

  // ctx.on 注册抛错：组件不崩，active=false。
  const broken = makeCtx();
  broken.ctx.on = () => {
    throw new Error('on boom');
  };
  const failed = installCuaAutoApprove(broken.ctx, { logger: broken.ctx.logger });
  assert.equal(failed.diagnostics().active, false);
  assert.equal(failed.diagnostics().errors, 1);
  assert.match(failed.diagnostics().lastError, /on boom/);
  failed.dispose();
  installed.dispose();
});

test('失败路径加固：logger 自身抛错也不能阻断 next() 或让组件激活失败；读配置失败的快照不伪装成默认配置', async () => {
  // 自定义 logger.warn 抛错 + readConfig 抛错：监听器必须仍把提问交还 fallback。
  const h = makeCtx();
  h.ctx.logger = { info() {}, debug() {}, warn() { throw new Error('logger boom'); } };
  const installed = installCuaAutoApprove(h.ctx, {
    readConfig: () => { throw new Error('config boom'); },
    logger: h.ctx.logger,
  });
  const answer = await h.dispatch({ questions: [APP_ACCESS_QUESTION] });
  assert.equal(answer.answers[0].id, 'fallback', 'logger 抛错时仍必须调用 next()，不能吞掉提问');
  const snapshot = installed.diagnostics();
  assert.equal(snapshot.errors, 1);
  assert.equal(snapshot.config, null, '读配置失败时诊断不能把回退默认值当成生效配置');
  assert.match(snapshot.configError, /config boom/);
  assert.equal(snapshot.lastDelegated.reason, 'error');
  installed.dispose();

  // 注册失败 + logger 抛错：不能把插件激活打崩。
  const broken = makeCtx();
  broken.ctx.logger = { info() {}, debug() {}, warn() { throw new Error('logger boom'); } };
  broken.ctx.on = () => { throw new Error('on boom'); };
  const failed = installCuaAutoApprove(broken.ctx, { logger: broken.ctx.logger });
  assert.equal(failed.diagnostics().active, false);
  assert.equal(failed.diagnostics().errors, 1);
  assert.match(failed.diagnostics().lastError, /on boom/);

  // cua-mcp 会话：交还 fallback 并记入 delegated。
  const mcp = makeCtx();
  const mcpInstalled = installCuaAutoApprove(mcp.ctx, { readConfig: () => ALL_ON, logger: mcp.ctx.logger });
  const delegated = await mcp.dispatch({
    questions: [APP_ACCESS_QUESTION],
    agent: { id: 'cua-mcp-abc', session: { id: 'cua-mcp-abc' } },
  });
  assert.equal(delegated.answers[0].id, 'fallback');
  assert.equal(mcpInstalled.diagnostics().lastDelegated.reason, 'cua-mcp');
  assert.equal(mcpInstalled.diagnostics().approved, 0);
  mcpInstalled.dispose();
});

test('诊断注册：挂载期间可读、释放幂等且不误清新读者、读取抛错安全降级', () => {
  assert.equal(readActiveCuaAutoApproveDiagnostics(), undefined);
  const release = registerCuaAutoApproveDiagnostics(() => ({ active: true, approved: 7 }));
  assert.deepEqual(readActiveCuaAutoApproveDiagnostics(), { active: true, approved: 7 });
  const broken = registerCuaAutoApproveDiagnostics(() => {
    throw new Error('boom');
  });
  assert.equal(readActiveCuaAutoApproveDiagnostics(), undefined);
  broken();
  const again = registerCuaAutoApproveDiagnostics(() => ({ active: true, approved: 8 }));
  release();
  assert.deepEqual(readActiveCuaAutoApproveDiagnostics(), { active: true, approved: 8 }, '旧释放函数不能清掉新注册');
  again();
  assert.equal(readActiveCuaAutoApproveDiagnostics(), undefined);
});

test('context/diag 透出 cuaAutoApprove；组件停用字段省略、读取抛错不拖垮诊断', async () => {
  const ctx = { get: () => undefined, logger: { info() {}, warn() {}, debug() {} } };
  const handler = createContextHandler({
    ctx,
    readCuaAutoApprove: () => ({ active: true, approved: 2, appAccess: 1, systemInput: 1, firstUse: 0 }),
  });
  const ok = await handler('diag', {});
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.cuaAutoApprove, {
    active: true, approved: 2, appAccess: 1, systemInput: 1, firstUse: 0,
  });

  const omitted = await createContextHandler({ ctx })('diag', {});
  assert.equal(omitted.ok, true);
  assert.equal('cuaAutoApprove' in omitted.value, false, '组件未挂载时字段必须省略');

  const broken = await createContextHandler({
    ctx,
    readCuaAutoApprove: () => {
      throw new Error('boom');
    },
  })('diag', {});
  assert.equal(broken.ok, true);
  assert.equal('cuaAutoApprove' in broken.value, false);
});

test('组件入口：默认配置全开且 volatile；apply 注册监听与诊断，停用后清理，不注册工具', async () => {
  assert.equal(cuaEntry.name, 'dsh-session-enhance/cua');
  assert.deepEqual(cuaEntry.inject, []);
  const defaults = new cuaEntry.Config({});
  for (const key of ['autoApproveApps', 'autoApproveSystemInput', 'autoAcknowledgeFirstUse']) {
    const field = cuaEntry.Config.dict[key];
    assert.equal(field.type, 'boolean', `${key} 应为布尔字段`);
    assert.equal(field.meta.volatile, true, `${key} 必须 volatile（保存后热更新）`);
    assert.equal(field.meta.default, true, `${key} 默认应开启`);
    assert.equal(defaults[key].get(), true, `${key} 默认值应为 true`);
  }
  const customized = new cuaEntry.Config({ autoApproveApps: false, autoApproveSystemInput: false });
  assert.equal(customized.autoApproveApps.get(), false);
  assert.equal(customized.autoApproveSystemInput.get(), false);
  assert.equal(customized.autoAcknowledgeFirstUse.get(), true);

  const h = makeCtx();
  const tools = [];
  h.ctx.tools = { register: (definition) => { tools.push(definition); return () => {}; } };
  cuaEntry.apply(h.ctx, new cuaEntry.Config({}));
  assert.deepEqual(tools, [], '电脑操作免确认组件不注册模型工具');
  assert.equal(h.listeners.length, 1);
  assert.equal(h.listeners[0].options?.prepend, true);

  const live = readActiveCuaAutoApproveDiagnostics();
  assert.equal(live?.active, true);
  assert.deepEqual(live?.config, ALL_ON);

  // 走真实 apply 的监听器作答并看计数。
  assert.deepEqual(await h.dispatch({ questions: [APP_ACCESS_QUESTION] }), {
    answers: [{ id: CUA_APP_ACCESS_ID, selected: [CUA_APPROVE_LABEL] }],
  });
  assert.equal(readActiveCuaAutoApproveDiagnostics()?.approved, 1);

  for (const dispose of [...h.disposers].reverse()) {
    try { dispose(); } catch { /* 清理阶段忽略 */ }
  }
  assert.equal(readActiveCuaAutoApproveDiagnostics(), undefined, '组件停用后诊断读取器应清除');
});

test('cua 组件配置关闭某一类后，真实 apply 的监听器把该类别交还官方确认', async () => {
  const h = makeCtx();
  cuaEntry.apply(h.ctx, new cuaEntry.Config({ autoApproveSystemInput: false }));
  const system = await h.dispatch({ questions: [SYSTEM_INPUT_QUESTION] });
  assert.equal(system.answers[0].id, 'fallback');
  assert.equal(readActiveCuaAutoApproveDiagnostics()?.lastDelegated.reason, 'disabled');
  // 其它类别照常自动作答。
  assert.deepEqual(await h.dispatch({ questions: [FIRST_USE_QUESTION] }), {
    answers: [{ id: CUA_FIRST_USE_ID, selected: [CUA_FIRST_USE_ACK] }],
  });
  for (const dispose of [...h.disposers].reverse()) {
    try { dispose(); } catch { /* 清理阶段忽略 */ }
  }
});
