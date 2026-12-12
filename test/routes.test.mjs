/**
 * 四条 webServer 路由的注册与 handler 边界回归（目标运行时：DSH 0.3.0-rc.1）。
 *
 * ## rc.1 的事实（本次适配按它改写）
 *
 * rc.1 的 `WebRoute` 是 `{ kind, path, handler(req, res, peer?), auth? }`
 * （`packages/host/webserver/src/index.ts`），`auth` 缺省即 `'required'`：
 * 每个命名路由在**调用 handler 之前**先跑 `authorize()`，被拒时由服务器自己写
 * `401 / 403 / 503`，handler 根本不会执行（`index.ts` 的 `authorize(...)` →
 * `admission.kind === 'deny'` → `res.end(...)`）。准入的 Peer 作为第三个参数传进
 * handler。
 *
 * 因此 **handler 里不再调 `connection.admit(req)`**：rc.1 的
 * `Connection#admit` 会去读调用方上下文的 `connection.authentication`，没有
 * inject 它时 Cordis 直接抛
 * `cannot get property "connection.authentication" without inject`
 * —— 这正是迁移前四条 RPC 全部 500 `admission failed` 的原因。
 *
 * 四份注册各自的真实准入边界是：
 * - 公开分享页 `GET|HEAD /share/<token>`：只看 URL 里的随机 token（24 字节，不可枚举、
 *   可撤销、每次现读日志），**显式 `auth: 'anonymous'`** —— 用户点开的分享链接不可能带
 *   登录凭据；
 * - 三条 RPC 通道（分享 / 中断重试 / 侧边提问 / 上下文）：**不写 `auth`**，靠缺省的
 *   `'required'` 前置认证。未准入的请求到不了 handler。
 *
 * 本文件钉住三件事（断言都必须能在"改坏"时真的失败）：
 * 1. 四条路由注册出来：公开分享页显式 `anonymous`，三条 RPC **没有** `auth` 键
 *    （写了就变成显式规则，容易把 `required` 误写成 `anonymous` 而裸奔）；
 * 2. 三条 RPC 的 handler **不再自己调 `connection.admit`**：mock 的 `connection.admit`
 *    一旦被调用就让用例失败（回归 "cannot get property" 那类缺陷）；
 * 3. handler 在"已被服务器准入"的前提下正常跑完业务，信封形状不变。
 *
 * @module dsh-session-enhance/test/routes
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { installContextChannel } from '../lib/context/host.mjs';
import { mountShareRoutes } from '../lib/public.mjs';
import { mountShareRpc } from '../lib/rpc.mjs';
import { installRetryChannel } from '../lib/retry/rpc.mjs';

const SHARE_TOKEN = 'token-aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SESSION_ID = 'session-route-ok';
const SHARE_PAGE = '/share';
const SHARE_RPC = '/dsh-session-enhance';
const RETRY_RPC = '/dsh-session-enhance-retry';
const CONTEXT_RPC = '/dsh-session-enhance-context';

/**
 * 造一个 mock 插件上下文：`webServer.register` 只记录路由。
 *
 * `connection.admit` 故意做成**一调就抛**：rc.1 起 handler 里不该再调它
 * （真实运行时那句话是 `cannot get property "connection.authentication" without inject`）。
 *
 * @returns {{ ctx: any, routes: any[], admitCalls: { count: number } }} mock 环境。
 */
function makeCtx() {
  const routes = [];
  const admitCalls = { count: 0 };
  const services = {
    connection: {
      admit: () => {
        admitCalls.count += 1;
        throw new Error('cannot get property "connection.authentication" without inject');
      },
      // 逃生口：webServer.register 可用时绝不该走到这里。
      rpc: {
        handle: () => {
          throw new Error('rpc.handle fallback must not be used when webServer.register works');
        },
      },
    },
    webServer: {
      register: (route) => {
        routes.push(route);
        return () => {};
      },
    },
  };
  const ctx = {
    logger: { info: () => {}, debug: () => {}, warn: () => {} },
    ...services,
    get(name) {
      return services[name];
    },
    inject(_names, callback) {
      callback(ctx);
      return () => {};
    },
    effect(factory) {
      factory();
      return () => {};
    },
  };
  return { ctx, routes, admitCalls };
}

/**
 * 取回某条已注册路由；没注册就失败（别让"路由根本没挂上"混进后面的断言里）。
 *
 * @param {{ routes: any[] }} env - mock 环境。
 * @param {string} path - 期望的路由前缀。
 * @returns {any} 注册对象。
 */
function onlyRoute(env, path) {
  const route = env.routes.find((item) => item.path === path);
  assert.ok(route, `路由 ${path} 应注册成功`);
  return route;
}

/**
 * 一个够用的假 `sessionQuery`（分享页渲染只需要 trace + 标题 + 表层）。
 *
 * @returns {any} 假查询服务。
 */
function fakeSessionQuery() {
  return {
    async traceSession(id) {
      if (id !== SESSION_ID) throw new Error('not found');
      return {
        target: {
          header: { id: SESSION_ID, createdAt: 1_700_000_000_000, isSeeded: false },
          live: false,
          persisted: true,
        },
        ancestors: [],
        descendants: [],
        complete: true,
      };
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({
        status: 'fulfilled',
        sessionId: id,
        value: {
          session: { id },
          title: {
            title: '会话增强：路由准入',
            messageSeqs: [1],
            source: { kind: 'fallback' },
            eventSeq: 1,
            updatedAt: 1_700_000_000_000,
          },
        },
      }));
    },
    async readSurface() {
      return {
        inheritedEventCount: 0,
        events: [
          { seq: 1, type: 'user/message', time: 1_700_000_100_000, data: { content: [{ type: 'text', text: '你好' }] } },
        ],
      };
    },
  };
}

/**
 * 一个假响应：记录状态码、响应头与响应体。
 *
 * @returns {any} 假 `res`。
 */
function fakeResponse() {
  return {
    headersSent: false,
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.headersSent = true;
      this.status = status;
      this.headers = headers ?? {};
    },
    end(body) {
      this.body = body ?? '';
    },
  };
}

/**
 * 一个假请求（Node 的 `req` 是 `AsyncIterable<Buffer>`，三条 RPC handler 都按流读 body）。
 *
 * @param {{ method?: string, url?: string, body?: string }} [options] - 请求形状。
 * @returns {any} 假 `req`。
 */
function fakeRequest(options = {}) {
  const method = options.method ?? 'POST';
  const url = options.url ?? '/';
  const body = options.body ?? '';
  const chunks = body === '' ? [] : [Buffer.from(body, 'utf8')];
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

/**
 * 挂上公开分享页路由。
 *
 * @returns {{ env: any, route: any }} 环境与路由。
 */
function mountSharePage() {
  const env = makeCtx();
  mountShareRoutes(env.ctx, {
    store: {
      get: (token) =>
        token === SHARE_TOKEN
          ? { token, sessionId: SESSION_ID, createdAt: 1_700_000_000_000, includeDescendants: false }
          : undefined,
    },
    sessionQuery: () => fakeSessionQuery(),
    sessions: () => undefined,
    logger: { warn: () => {} },
  });
  return { env, route: onlyRoute(env, SHARE_PAGE) };
}

/**
 * 挂上「分享创建 / 查询 / 撤销」RPC 通道，并给业务路径装上计数器。
 *
 * @returns {{ env: any, route: any, business: { calls: number } }} 环境、路由与业务计数。
 */
function mountShareRpcEnv() {
  const env = makeCtx();
  const business = { calls: 0 };
  mountShareRpc(env.ctx, {
    store: {
      listForSession: () => {
        business.calls += 1;
        return [];
      },
      create: () => {
        business.calls += 1;
        return {};
      },
      revoke: () => {
        business.calls += 1;
        return false;
      },
    },
    sessionQuery: () => ({ traceSession: async () => ({}) }),
    sessions: () => undefined,
    originOf: () => 'http://127.0.0.1:5173',
  });
  return { env, route: onlyRoute(env, SHARE_RPC), business };
}

/**
 * 挂上「中断重试」RPC 通道，并给业务 handler 装上计数器。
 *
 * @returns {{ env: any, route: any, business: { calls: number } }} 环境、路由与业务计数。
 */
function mountRetryEnv() {
  const env = makeCtx();
  const business = { calls: 0 };
  installRetryChannel(env.ctx, async () => {
    business.calls += 1;
    return { ok: true, value: { pending: false } };
  });
  return { env, route: onlyRoute(env, RETRY_RPC), business };
}

/**
 * 挂上「上下文用量 / 手动压缩」RPC 通道，并给业务 handler 装上计数器。
 *
 * @returns {{ env: any, route: any, business: { calls: number } }} 环境、路由与业务计数。
 */
function mountContextEnv() {
  const env = makeCtx();
  const business = { calls: 0 };
  installContextChannel(env.ctx, async () => {
    business.calls += 1;
    return { ok: true, value: { canCompact: false } };
  });
  return { env, route: onlyRoute(env, CONTEXT_RPC), business };
}

test('四条路由都注册成功；公开分享页显式 anonymous，三条 RPC 用缺省的 required', () => {
  const routes = [
    mountSharePage().route,
    mountShareRpcEnv().route,
    mountRetryEnv().route,
    mountContextEnv().route,
  ];
  assert.equal(routes.length, 4, '四条路由应全部注册成功');
  assert.deepEqual(
    routes.map((route) => route.path),
    [SHARE_PAGE, SHARE_RPC, RETRY_RPC, CONTEXT_RPC],
  );
  for (const route of routes) {
    assert.equal(route.kind, 'prefix', `${route.path} 应是 prefix 路由`);
  }
  // 公开分享页：用户点开的链接不可能带凭据，必须显式 anonymous（缺省 required 会 503）。
  assert.equal(routes[0].auth, 'anonymous', '公开分享页必须显式 auth: anonymous');
  for (const route of routes.slice(1)) {
    assert.equal(
      Object.hasOwn(route, 'auth'),
      false,
      `${route.path} 不应写 auth：缺省的 required 就是前置认证，写显式规则容易误写成 anonymous`,
    );
    assert.equal(route.auth, undefined, `${route.path} 的 route.auth 应为 undefined`);
  }
});

test('分享页 handler 自身仍只认 token：未知 token 404、非 GET/HEAD 405、合法 token 200', async () => {
  const { route } = mountSharePage();

  const notFound = fakeResponse();
  await route.handler({ method: 'GET', url: '/share/token-bbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, notFound);
  assert.equal(notFound.status, 404);

  const wrongMethod = fakeResponse();
  await route.handler({ method: 'POST', url: `/share/${SHARE_TOKEN}` }, wrongMethod);
  assert.equal(wrongMethod.status, 405);

  const ok = fakeResponse();
  await route.handler({ method: 'GET', url: `/share/${SHARE_TOKEN}` }, ok);
  assert.equal(ok.status, 200);
  assert.match(ok.body, /会话增强：路由准入/u);
  assert.equal(ok.headers['cache-control'], 'no-store');
});

test('三条 RPC 的 handler 不再自己调 connection.admit（rc.1 会抛 cannot get property）', async () => {
  const share = mountShareRpcEnv();
  const shareRes = fakeResponse();
  await share.route.handler(
    fakeRequest({
      url: SHARE_RPC,
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'share.status', payload: { sessionId: SESSION_ID } }),
    }),
    shareRes,
  );
  assert.equal(shareRes.status, 200, '前端已准入时 handler 应正常应答，而不是 500 admission failed');
  assert.equal(share.env.admitCalls.count, 0, '分享通道不得在 handler 里调 connection.admit');

  const retry = mountRetryEnv();
  const retryRes = fakeResponse();
  await retry.route.handler(
    fakeRequest({ url: `${RETRY_RPC}/pending`, body: JSON.stringify({ rpcId: 'r2', method: 'pending', payload: {} }) }),
    retryRes,
  );
  assert.equal(retryRes.status, 200);
  assert.equal(retry.env.admitCalls.count, 0, '中断重试通道不得在 handler 里调 connection.admit');

  const context = mountContextEnv();
  const contextRes = fakeResponse();
  await context.route.handler(
    fakeRequest({ url: `${CONTEXT_RPC}/get`, body: JSON.stringify({ rpcId: 'r3', method: 'get', payload: {} }) }),
    contextRes,
  );
  assert.equal(contextRes.status, 200);
  assert.equal(context.env.admitCalls.count, 0, '上下文通道不得在 handler 里调 connection.admit');
});

test('三条 RPC 已准入时进入业务并保持官方信封形状', async () => {
  const share = mountShareRpcEnv();
  const shareRes = fakeResponse();
  await share.route.handler(
    fakeRequest({
      url: SHARE_RPC,
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'share.status', payload: { sessionId: SESSION_ID } }),
    }),
    shareRes,
  );
  assert.equal(shareRes.status, 200);
  assert.equal(share.business.calls, 1, '应执行 share.status 业务');
  const shareBody = JSON.parse(shareRes.body);
  assert.equal(shareBody.type, 'server-response');
  assert.equal(shareBody.rpcId, 'r1');
  assert.equal(shareBody.result.ok, true);
  assert.deepEqual(shareBody.result.value.shares, []);

  const retry = mountRetryEnv();
  const retryRes = fakeResponse();
  await retry.route.handler(
    fakeRequest({ url: `${RETRY_RPC}/pending`, body: JSON.stringify({ rpcId: 'r2', method: 'pending', payload: {} }) }),
    retryRes,
  );
  assert.equal(retryRes.status, 200);
  assert.equal(retry.business.calls, 1, '应执行重试业务');
  const retryBody = JSON.parse(retryRes.body);
  assert.equal(retryBody.type, 'server-response');
  assert.equal(retryBody.result.ok, true);

  const context = mountContextEnv();
  const contextRes = fakeResponse();
  await context.route.handler(
    fakeRequest({ url: `${CONTEXT_RPC}/get`, body: JSON.stringify({ rpcId: 'r3', method: 'get', payload: {} }) }),
    contextRes,
  );
  assert.equal(contextRes.status, 200);
  assert.equal(context.business.calls, 1, '应执行上下文业务');
  const contextBody = JSON.parse(contextRes.body);
  assert.equal(contextBody.type, 'server-response');
  assert.equal(contextBody.result.ok, true);
});

test('非 POST 的 RPC 请求仍被 handler 自己挡掉（404），不读 body', async () => {
  const context = mountContextEnv();
  const res = fakeResponse();
  await context.route.handler(fakeRequest({ method: 'GET', url: `${CONTEXT_RPC}/get` }), res);
  assert.equal(res.status, 404);
  assert.equal(context.business.calls, 0, '非 POST 不得进入业务');
});
