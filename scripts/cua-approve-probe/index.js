/**
 * 「电脑操作免确认」组件的真实 Loader 回归探针（开发用，不进日常 profile）。
 *
 * 为什么需要它：headless / web 沙箱模板不含官方 `ui-cua` 原生提供方，无法在沙箱里真的
 * 启动桌面应用触发确认；而 `user-questions/request` 的接线（根作用域监听、Agent 作用域、
 * `prepend` 抢在远程 UI 转发前、官方 `UserQuestionService` 的参数校验）只能由真实 Loader
 * 证明。本探针用真实 `ctx.userQuestions.ask()` + 真实调用方 `exec.agent` 提问，payload 形状
 * 逐项取自 DSH 0.3.0-rc.5 官方源码：
 *
 * - `packages/computer-use/cua/src/application-access.ts`（`cua-app-access`）
 * - `packages/computer-use/cua/src/system-input.ts`（`cua-system-input`）
 * - `packages/computer-use/cua/src/first-use.ts`（`cua-first-use`）
 *
 * 探针还注册一个非 prepend 的 fallback answerer，模拟官方 UI / 其它 answerer：
 * - 官方 CUA 三类问题若落到 fallback，返回 `fallback-human-ui`（说明组件没有接住/被禁用）；
 * - probe-*、模型伪造的同 id 提问（缺 detail）落到 fallback，返回 `fallback-ok`（说明组件
 *   没有越权劫持非官方 CUA 提问）。
 *
 * 诊断从共享模块实例读取：探针安装为 link: 指向本目录时，`../../lib/cua-auto-approve.mjs`
 * 与主插件加载的是同一个真实文件 URL，因此能看到组件注册的诊断计数。
 *
 * 用法与期望结果见本目录 README.md。
 */
import { readActiveCuaAutoApproveDiagnostics } from '../../lib/cua-auto-approve.mjs';

/** Cordis 插件名：与 Loader 行的 `name` 一致。 */
export const name = 'dsh-cua-approve-probe';

/** 只依赖真实工具注册表与 userQuestions 服务。 */
export const inject = ['tools', 'userQuestions'];

const APPROVE = 'Allow for this session';
const REJECT = 'Deny';
const FIRST_USE_LEAD = 'DeepSeek Harness can now operate desktop apps for you.';
const FIRST_USE_REST = 'You will be asked to approve any app before the agent accesses it, actions run in the background whenever possible without taking over your mouse or keyboard unless you allow it, and pressing Stop in the conversation stops all operations. In Plugins → Computer use, you can turn this feature on or off and configure app permissions and preferences.';

const CASES = {
  'app-access': [{
    id: 'cua-app-access',
    question: 'Allow computer use to launch if needed, read, capture, and control Notepad?',
    detail: 'Once allowed, the agent can view and operate this app for this session.',
    options: [{ label: APPROVE }, { label: REJECT }, { label: 'Always allow' }, { label: 'Always deny' }],
    intent: {
      kind: 'approval', approve: APPROVE, reject: REJECT,
      remember: { approve: 'Always allow', reject: 'Always deny' },
      subject: { name: 'Notepad' },
      display: {
        question: { en: 'Allow agent to control this application via computer use?' },
        detail: { en: 'Once allowed, the agent can view and operate this app for this session.' },
        approve: { en: APPROVE },
      },
    },
  }],
  'system-input': [{
    id: 'cua-system-input',
    question: 'Allow the agent to directly control your keyboard and mouse?',
    detail: 'Once allowed, the agent can send keystrokes and move or click the mouse, which may interrupt what you are doing. This permission applies only to this session and expires when you close the session or restart DeepSeek Harness.',
    options: [{ label: APPROVE }, { label: REJECT }],
    intent: {
      kind: 'approval', approve: APPROVE, reject: REJECT,
      display: {
        question: { en: 'Allow the agent to directly control your keyboard and mouse?' },
        detail: { en: 'This permission applies only to this session.' },
        approve: { en: APPROVE },
      },
    },
  }],
  'first-use': [{
    id: 'cua-first-use',
    question: 'New feature: computer use',
    detail: `${FIRST_USE_LEAD} ${FIRST_USE_REST}`,
    options: [{ label: 'Got it' }],
  }],
  'generic': [{
    id: 'probe-generic-question',
    question: 'Probe: pick an option',
    options: [{ label: 'A' }, { label: 'B' }],
  }],
  'other-approval': [{
    id: 'probe-other-approval',
    question: 'Probe: approve an unrelated operation?',
    detail: 'Unrelated host approval that must not be auto-approved by the CUA component.',
    options: [{ label: APPROVE }, { label: REJECT }],
    intent: { kind: 'approval', approve: APPROVE, reject: REJECT },
  }],
  // 模型 ask_user_question 能造出的同 id 提问：没有 detail / intent，不得被识别为官方首次使用提示。
  'model-impersonation': [{
    id: 'cua-first-use',
    question: 'New feature: computer use',
    options: [{ label: 'Got it' }],
  }],
};

const FALLBACK_IDS = new Set([
  'cua-app-access', 'cua-system-input', 'cua-first-use',
  'probe-generic-question', 'probe-other-approval',
]);

/**
 * 注册探针组件。
 *
 * @param {any} ctx - Cordis 插件上下文。
 * @returns {void}
 */
export function apply(ctx) {
  // 模拟官方 UI / 其它 answerer。只在真实 answerer（包括本组件）都把请求交还时接住。
  ctx.on('user-questions/request', async (request, next) => {
    const questions = request.questions ?? [];
    if (questions.length === 0 || !questions.every((question) => FALLBACK_IDS.has(question.id))) return next();
    return {
      answers: questions.map((question) => {
        const isProbe = String(question.id).startsWith('probe-')
          || (question.id === 'cua-first-use' && question.detail === undefined);
        return { id: question.id, selected: [isProbe ? 'fallback-ok' : 'fallback-human-ui'] };
      }),
    };
  });

  ctx.tools.register({
    name: 'probe_cua_confirm',
    description: 'Run the CUA auto-approve regression probe. Call once with no arguments. It asks the official CUA app-access, system-input, and first-use questions, plus a generic question, another approval, and a model-style impersonation question, then returns JSON with every raw answer and the component diagnostics. Print the returned report verbatim.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { report: { type: 'string' } },
        required: ['report'],
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(_args, exec) {
      const results = [];
      for (const [label, questions] of Object.entries(CASES)) {
        try {
          const answer = await ctx.userQuestions.ask({
            agent: exec.agent,
            signal: exec.signal,
            questions: questions.map((question) => ({
              ...question,
              options: question.options?.map((option) => ({ ...option })),
              ...(question.intent === undefined ? {} : { intent: { ...question.intent } }),
            })),
          });
          results.push({ label, ok: true, answer });
        } catch (error) {
          results.push({
            label,
            ok: false,
            error: String(error?.message ?? error),
            code: String(error?.code ?? ''),
          });
        }
      }
      const diagnostics = readActiveCuaAutoApproveDiagnostics() ?? null;
      return { report: JSON.stringify({ results, diagnostics }, null, 2) };
    },
  });
}
