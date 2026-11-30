/**
 * HTTP 路由：配置页读状态、手动跑一轮、清空溢写目录。
 *
 * 三条路由都走 `auth: 'required'`，与 DSH 其它本地页面接口一致——鉴权交给宿主，
 * 这里只负责方法分流、响应形状和错误兜底，不自己写一套认证（自写的那套迟早
 * 和宿主的会话机制对不上）。
 *
 * 所有 handler 都保证"有响应"：内部抛错也变成 500 + `{ error }`，绝不把异常
 * 漏回宿主的事件循环。
 */

import {
  ROUTE_CLEAN_SPILL_AI,
  ROUTE_CLEAR_SPILL,
  ROUTE_MEMDISK_CREATE,
  ROUTE_RUN,
  ROUTE_STATE,
  ROUTE_USAGE,
} from './contract.js'

/** 所有响应共用这两个头：状态会变，不能让浏览器或代理缓存。 */
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

/** 把异常压成能放进 JSON 的一行文本。 */
function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/** logger 可缺省；日志本身失败也不能影响响应。 */
function warn(logger, message) {
  try {
    if (logger && typeof logger.warn === 'function') logger.warn(message)
  } catch {
    /* 忽略 */
  }
}

/** 请求方法，一律大写比较。 */
function methodOf(request) {
  const method = request && typeof request.method === 'string' ? request.method : ''
  return method === '' ? 'GET' : method.toUpperCase()
}

/**
 * 发一个 JSON 响应。
 * @param {object} response Node http.ServerResponse
 * @param {number} status
 * @param {unknown} payload undefined 表示只要头不要正文（HEAD）
 * @param {Record<string, string>} [extraHeaders]
 */
function sendJson(response, status, payload, extraHeaders) {
  if (!response || typeof response.writeHead !== 'function') return
  try {
    response.writeHead(status, { ...JSON_HEADERS, ...(extraHeaders ?? {}) })
    if (payload === undefined) response.end()
    else response.end(JSON.stringify(payload))
  } catch {
    try {
      response.end()
    } catch {
      /* 连接已经断了 */
    }
  }
}

/**
 * 状态接口：GET/HEAD。
 * @param {() => Promise<object>} buildState
 * @param {object} [logger]
 */
function stateHandler(buildState, logger) {
  return async (request, response) => {
    const method = methodOf(request)
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(response, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' })
      return
    }
    if (method === 'HEAD') {
      // 探活不该去量磁盘：只要头
      sendJson(response, 200, undefined)
      return
    }
    try {
      if (typeof buildState !== 'function') throw new TypeError('buildState 未注入')
      sendJson(response, 200, await buildState())
    } catch (error) {
      warn(logger, `dsh-tmp-memdisk: 状态接口失败: ${errorText(error)}`)
      sendJson(response, 500, { error: errorText(error) })
    }
  }
}

/**
 * 只接受 POST 的动作接口。
 * @param {() => Promise<object>} produce
 * @param {object} [logger]
 * @param {string} label 日志里标识是哪条接口
 */
function postHandler(produce, logger, label) {
  return async (request, response) => {
    if (methodOf(request) !== 'POST') {
      sendJson(response, 405, { error: 'method-not-allowed' }, { allow: 'POST' })
      return
    }
    // 这两条接口不带参数，但请求体要读掉，否则连接会挂在那里
    try {
      if (typeof request.resume === 'function') request.resume()
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof produce !== 'function') throw new TypeError(`${label} 处理器未注入`)
      sendJson(response, 200, await produce())
    } catch (error) {
      warn(logger, `dsh-tmp-memdisk: ${label} 失败: ${errorText(error)}`)
      sendJson(response, 500, { error: errorText(error) })
    }
  }
}

/**
 * 只接受 POST 且从请求体读 JSON 的动作接口（创建 memdisk 需要带 sizeMb）。
 * 请求体封顶 8KB，读不出来或不是对象时用空对象交给 produce 自己校验。
 * @param {(body: object) => Promise<object>} produce
 * @param {object} [logger]
 * @param {string} label
 */
function jsonPostHandler(produce, logger, label) {
  return async (request, response) => {
    if (methodOf(request) !== 'POST') {
      sendJson(response, 405, { error: 'method-not-allowed' }, { allow: 'POST' })
      return
    }
    let body = {}
    try {
      const chunks = []
      let total = 0
      for await (const chunk of request) {
        total += chunk.length
        if (total > 8192) break
        chunks.push(chunk)
      }
      const text = Buffer.concat(chunks).toString('utf8')
      if (text !== '') {
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
      }
    } catch {
      body = {}
    }
    try {
      if (typeof produce !== 'function') throw new TypeError(`${label} 处理器未注入`)
      sendJson(response, 200, await produce(body))
    } catch (error) {
      warn(logger, `dsh-tmp-memdisk: ${label} 失败: ${errorText(error)}`)
      sendJson(response, 500, { error: errorText(error) })
    }
  }
}

/**
 * 取 webServer 服务：优先直接属性，其次 ctx.get('webServer')。
 * @param {object} ctx
 * @returns {{ register?: Function } | undefined}
 */
function resolveServer(ctx) {
  if (!ctx) return undefined
  try {
    const direct = ctx.webServer
    if (direct && typeof direct.register === 'function') return direct
  } catch {
    /* 没 inject 时读属性可能抛，落到下面再试一次 */
  }
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (viaGet && typeof viaGet.register === 'function') return viaGet
  } catch {
    /* 同上 */
  }
  return undefined
}

/**
 * 注册六条路由。
 *
 * @param {object} options
 * @param {object} options.ctx 插件上下文（用它的 webServer）
 * @param {() => Promise<object>} options.buildState 状态快照
 * @param {() => Promise<object>} options.runOnce 手动跑一轮
 * @param {() => Promise<object>} options.clearSpill 清空溢写目录
 * @param {() => Promise<object>} options.cleanSpill 用模型清理已落盘文件
 * @param {(body: object) => Promise<object>} options.createVolume 创建内存盘
 * @param {() => Promise<object>} [options.usage] 侧栏用的轻量用量快照
 * @param {object} [options.logger] 有 warn 就记一笔，缺省静默
 * @returns {() => void} 撤掉所有注册的 disposer（可重复调用）
 */
export function registerRoutes({
  ctx,
  buildState,
  runOnce,
  clearSpill,
  cleanSpill,
  createVolume,
  usage,
  logger,
} = {}) {
  const server = resolveServer(ctx)
  if (!server) {
    warn(logger, 'dsh-tmp-memdisk: 没有 webServer 服务，跳过 /dsh-tmp-memdisk/* 路由注册')
    return () => {}
  }

  const disposers = []
  const add = (path, handler) => {
    try {
      const disposer = server.register({ kind: 'exact', path, auth: 'required', handler })
      if (typeof disposer === 'function') disposers.push(disposer)
    } catch (error) {
      warn(logger, `dsh-tmp-memdisk: 注册路由 ${path} 失败: ${errorText(error)}`)
    }
  }

  add(ROUTE_STATE, stateHandler(buildState, logger))
  // 侧栏那一行：和状态接口同一个 handler 形状（GET/HEAD），但走的是只 statfs 的轻量快照。
  add(ROUTE_USAGE, stateHandler(usage, logger))
  add(ROUTE_RUN, postHandler(runOnce, logger, '手动清理'))
  add(ROUTE_CLEAR_SPILL, postHandler(clearSpill, logger, '清空溢写目录'))
  add(ROUTE_CLEAN_SPILL_AI, postHandler(cleanSpill, logger, 'AI 清理落盘文件'))
  add(ROUTE_MEMDISK_CREATE, jsonPostHandler(createVolume, logger, '创建内存盘'))

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch (error) {
        warn(logger, `dsh-tmp-memdisk: 注销路由失败: ${errorText(error)}`)
      }
    }
  }
}
