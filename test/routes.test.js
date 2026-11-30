/**
 * routes.js 的测试：只断言"注册了什么、方法分支怎么走"。
 *
 * 用假的 ctx.webServer 收集注册项，用假的 req/res 检查响应；不启真实 HTTP 服务器，
 * 也不碰真实的状态构建逻辑。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ROUTE_CLEAN_SPILL_AI,
  ROUTE_CLEAR_SPILL,
  ROUTE_MEMDISK_CREATE,
  ROUTE_RUN,
  ROUTE_STATE,
  ROUTE_USAGE,
} from '../src/host/contract.js'
import { registerRoutes } from '../src/host/routes.js'

/** 假的 res：照 Node http.ServerResponse 中这段代码用到的部分实现。 */
function fakeRes() {
  const res = {
    status: 0,
    headers: {},
    body: undefined,
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      res.status = status
      res.headers = { ...(headers ?? {}) }
      res.headersSent = true
    },
    end(body) {
      res.writableEnded = true
      if (body !== undefined) res.body = String(body)
    },
  }
  return res
}

/** 假的 req。 */
function fakeReq(method) {
  return {
    method,
    resumed: false,
    resume() {
      this.resumed = true
    },
  }
}

/** 假的 ctx：注册项进 routes，撤掉时记到 disposed。 */
function fakeCtx({ failOnPath } = {}) {
  const routes = []
  const disposed = []
  const ctx = {
    webServer: {
      register(route) {
        if (failOnPath === route.path) throw new Error('duplicate route')
        routes.push(route)
        return () => {
          disposed.push(route.path)
        }
      },
    },
  }
  return { ctx, routes, disposed }
}

/** 注册一遍，返回断言要用的东西。 */
function setup(overrides = {}) {
  const fake = fakeCtx(overrides)
  const calls = { buildState: 0, runOnce: 0, clearSpill: 0, cleanSpill: 0, usage: 0 }
  const warnings = []
  const handlers = overrides.handlers ?? {}
  const dispose = registerRoutes({
    ctx: 'ctx' in overrides ? overrides.ctx : fake.ctx,
    buildState: handlers.buildState ?? (async () => {
      calls.buildState += 1
      return { at: '2026-01-01T00:00:00.000Z', usage: { pct: 42 }, lastRun: null }
    }),
    runOnce: handlers.runOnce ?? (async () => {
      calls.runOnce += 1
      return { at: '2026-01-01T00:00:00.000Z', action: 'none', freedMb: 0 }
    }),
    clearSpill: handlers.clearSpill ?? (async () => {
      calls.clearSpill += 1
      return { cleared: 2, freedMb: 3 }
    }),
    cleanSpill: handlers.cleanSpill ?? (async () => {
      calls.cleanSpill += 1
      return { action: 'spill-ai', deleted: 1, freedMb: 4 }
    }),
    usage: handlers.usage ?? (async () => {
      calls.usage += 1
      return { at: '2026-01-01T00:00:00.000Z', name: 'DSHTmp', mounted: true, pct: 42 }
    }),
    createVolume: handlers.createVolume ?? (async () => ({ ok: false, error: 'not-configured' })),
    logger: 'logger' in overrides ? overrides.logger : { warn: (message) => warnings.push(message) },
  })
  const byPath = new Map(fake.routes.map((route) => [route.path, route]))
  return { ...fake, dispose, calls, warnings, byPath }
}

/** 按方法调一次路由。 */
async function call(route, method) {
  const res = fakeRes()
  const req = fakeReq(method)
  await route.handler(req, res)
  return { res, req }
}

test('registerRoutes：六条路由都用 exact + auth:required 注册', () => {
  const { routes, byPath } = setup()
  assert.equal(routes.length, 6)
  for (const path of [ROUTE_STATE, ROUTE_RUN, ROUTE_CLEAR_SPILL, ROUTE_CLEAN_SPILL_AI, ROUTE_MEMDISK_CREATE, ROUTE_USAGE]) {
    const route = byPath.get(path)
    assert.ok(route, `缺少路由 ${path}`)
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required')
    assert.equal(typeof route.handler, 'function')
  }
})

test('registerRoutes：GET/HEAD 状态接口返回 JSON，HEAD 不带正文', async () => {
  const { byPath, calls } = setup()
  const route = byPath.get(ROUTE_STATE)

  const got = await call(route, 'GET')
  assert.equal(got.res.status, 200)
  assert.equal(got.res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(got.res.headers['cache-control'], 'no-store')
  assert.equal(JSON.parse(got.res.body).usage.pct, 42)
  assert.equal(calls.buildState, 1)

  const head = await call(route, 'HEAD')
  assert.equal(head.res.status, 200)
  assert.equal(head.res.body, undefined, 'HEAD 不应带正文')
  assert.equal(head.res.headers['content-type'], 'application/json; charset=utf-8')
})

test('registerRoutes：状态接口拒绝 POST 并给 Allow 头', async () => {
  const { byPath, calls } = setup()
  const { res } = await call(byPath.get(ROUTE_STATE), 'POST')
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'GET, HEAD')
  assert.equal(calls.buildState, 0, '方法不对时不该真正构建状态')
})

test('registerRoutes：GET /usage 给侧栏的轻量快照，HEAD 只回头，POST 被拒', async () => {
  const { byPath, calls } = setup()
  const route = byPath.get(ROUTE_USAGE)

  const got = await call(route, 'GET')
  assert.equal(got.res.status, 200)
  assert.equal(got.res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(got.res.headers['cache-control'], 'no-store', '轮询接口不能被缓存')
  const body = JSON.parse(got.res.body)
  assert.equal(body.name, 'DSHTmp')
  assert.equal(body.pct, 42)
  assert.equal(body.mounted, true)
  assert.equal(calls.usage, 1)

  const rejected = await call(route, 'POST')
  assert.equal(rejected.res.status, 405)
  assert.equal(rejected.res.headers.allow, 'GET, HEAD')
  assert.equal(calls.usage, 1, '方法不对时不该再去量盘')
})

test('registerRoutes：/usage 测量失败时给 500 + error，不抛给事件循环', async () => {
  const { byPath } = setup({
    handlers: { usage: async () => { throw new Error('statfs down') } },
  })
  const { res } = await call(byPath.get(ROUTE_USAGE), 'GET')
  assert.equal(res.status, 500)
  assert.equal(JSON.parse(res.body).error, 'statfs down')
})

test('registerRoutes：POST /run 跑一轮评估，GET 被拒', async () => {
  const { byPath, calls } = setup()
  const route = byPath.get(ROUTE_RUN)

  const rejected = await call(route, 'GET')
  assert.equal(rejected.res.status, 405)
  assert.equal(rejected.res.headers.allow, 'POST')
  assert.equal(calls.runOnce, 0)

  const ok = await call(route, 'POST')
  assert.equal(ok.res.status, 200)
  assert.equal(ok.res.headers['cache-control'], 'no-store')
  assert.equal(JSON.parse(ok.res.body).action, 'none')
  assert.equal(calls.runOnce, 1)
  assert.equal(ok.req.resumed, true, '应把请求体读掉，别把连接挂着')
})

test('registerRoutes：POST 清空溢写目录，其它方法被拒', async () => {
  const { byPath, calls } = setup()
  const route = byPath.get(ROUTE_CLEAR_SPILL)

  const rejected = await call(route, 'DELETE')
  assert.equal(rejected.res.status, 405)
  assert.equal(rejected.res.headers.allow, 'POST')

  const ok = await call(route, 'POST')
  assert.equal(ok.res.status, 200)
  assert.deepEqual(JSON.parse(ok.res.body), { cleared: 2, freedMb: 3 })
  assert.equal(calls.clearSpill, 1)
})

test('registerRoutes：POST /memdisk/create 把 JSON body 交给 createVolume', async () => {
  const seen = []
  const { byPath } = setup({
    handlers: {
      createVolume: async (body) => {
        seen.push(body)
        return { ok: true, name: 'DSHTmp', sizeMb: body.sizeMb }
      },
    },
  })
  const route = byPath.get(ROUTE_MEMDISK_CREATE)
  assert.ok(route, `缺少路由 ${ROUTE_MEMDISK_CREATE}`)
  const fakeRes = () => ({
    status: 0, headers: {}, body: undefined, headersSent: false, writableEnded: false,
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {}; this.headersSent = true },
    end(body) { this.writableEnded = true; if (body !== undefined) this.body = String(body) },
  })
  const jsonBody = JSON.stringify({ sizeMb: 1024, name: 'TmpExtra' })
  const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from(jsonBody) } }
  const res = fakeRes()
  await route.handler(req, res)
  assert.equal(res.status, 200)
  assert.deepEqual(seen, [{ sizeMb: 1024, name: 'TmpExtra' }])
  assert.equal(JSON.parse(res.body).ok, true)

  const badMethod = fakeRes()
  await route.handler({ method: 'GET' }, badMethod)
  assert.equal(badMethod.status, 405)
  assert.equal(badMethod.headers.allow, 'POST')
})

test('registerRoutes：POST 用模型清理已落盘文件，其它方法被拒', async () => {
  const { byPath, calls } = setup()
  const route = byPath.get(ROUTE_CLEAN_SPILL_AI)

  const rejected = await call(route, 'GET')
  assert.equal(rejected.res.status, 405)
  assert.equal(rejected.res.headers.allow, 'POST')

  const ok = await call(route, 'POST')
  assert.equal(ok.res.status, 200)
  assert.deepEqual(JSON.parse(ok.res.body), { action: 'spill-ai', deleted: 1, freedMb: 4 })
  assert.equal(calls.cleanSpill, 1)
  assert.equal(ok.req.resumed, true, '应把请求体读掉，别把连接挂着')
})

test('registerRoutes：内部抛错时 500 并带 error 字段', async () => {
  const { byPath } = setup({
    handlers: {
      buildState: async () => {
        throw new Error('boom')
      },
    },
  })
  const { res } = await call(byPath.get(ROUTE_STATE), 'GET')
  assert.equal(res.status, 500)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(JSON.parse(res.body).error, 'boom')
})

test('registerRoutes：没有 webServer 时返回空 disposer 并记 warn', () => {
  const warnings = []
  const dispose = registerRoutes({
    ctx: {},
    buildState: async () => ({}),
    runOnce: async () => ({}),
    clearSpill: async () => ({}),
    logger: { warn: (message) => warnings.push(message) },
  })
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes('webServer'), `警告里应说明缺 webServer: ${warnings[0]}`)

  // ctx / logger 都缺也不能抛
  const bare = registerRoutes({ ctx: undefined })
  assert.equal(typeof bare, 'function')
  bare()
})

test('registerRoutes：disposer 撤掉所有注册且可重复调用', () => {
  const { routes, disposed, dispose } = setup()
  assert.equal(routes.length, 6)
  dispose()
  assert.equal(disposed.length, 6)
  dispose()
  assert.equal(disposed.length, 6, '重复调用不应重复注销')
})

test('registerRoutes：单条注册失败不影响其余，并记下日志', () => {
  const warnings = []
  const { routes, disposed, dispose } = setup({ failOnPath: ROUTE_RUN, logger: { warn: (m) => warnings.push(m) } })
  assert.equal(routes.length, 5)
  assert.ok(warnings.some((message) => message.includes(ROUTE_RUN)), `应记下失败的路由: ${warnings}`)
  dispose()
  assert.equal(disposed.length, 5)
})
