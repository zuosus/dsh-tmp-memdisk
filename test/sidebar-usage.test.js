/**
 * 侧栏用量行的行为测试。
 *
 * 这一行是「{卷名} 已占用 {百分比}」这条需求的唯一载体，所以断言落在行为上，
 * 不用「源码里有这个字符串」代替：
 *   * 文案：挂载中给百分比，未挂载与测量失败各说各的；
 *   * 轮询：挂载立刻拉一次，之后按短间隔拉，页面隐藏时跳过，卸载时清定时器；
 *   * 开关：sidebarUsage 关掉时不注册任何 slot，打开时注册三个（行 / 行尾 / 主面板），
 *     配置推送变化时跟着装拆。
 *
 * 浏览器半是按构建顺序拼进同一作用域的片段，这里按同一顺序求值，再覆盖
 * copy.js 顶部的 `React` / `h` 句柄，用假实现撑住 hook 与元素树。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const FRAGMENTS = ['copy.js', 'util.js', 'styles.js', 'hooks.js', 'components.js', 'sidebar.js']

/** 假的元素树节点。 */
function node(tag, props, children) {
  return { tag, props: props ?? {}, children }
}

/** 假的 React：useState 用槽位；重渲染 = 游标归零后再调一次组件。 */
function makeReact() {
  const mount = { slots: [], cursor: 0, effects: [], cleanups: [] }
  const React = {
    useState(initial) {
      const index = mount.cursor++
      if (!(index in mount.slots)) mount.slots[index] = typeof initial === 'function' ? initial() : initial
      return [mount.slots[index], (next) => {
        mount.slots[index] = typeof next === 'function' ? next(mount.slots[index]) : next
      }]
    },
    useEffect(effect) {
      if (!mount.started) mount.effects.push(effect)
    },
    useMemo(factory) {
      return factory()
    },
    useCallback(fn) {
      return fn
    },
    useRef(initial) {
      const index = mount.cursor++
      if (!(index in mount.slots)) mount.slots[index] = { current: initial }
      return mount.slots[index]
    },
  }
  return { React, mount }
}

/** 把片段拼起来求值，返回一个接收 React / h 的工厂。 */
function compile() {
  const source = FRAGMENTS
    .map((name) => readFileSync(new URL(`../src/client/${name}`, import.meta.url), 'utf8'))
    .join('\n')
  return new Function(`${source}
React = arguments[0]
h = arguments[1]
return { createSidebarUsage, usageText, SidebarUsageTrailing, SidebarUsageIcon, SIDEBAR_PANEL_ID, USAGE_POLL_MS, ROUTE_USAGE }`)
}

/** 收集元素树里的纯文本。 */
function textOf(tree) {
  if (tree === null || tree === undefined || tree === false || tree === true) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  return textOf(tree.children)
}

/** 测试用的 t：只做 {name} 插值。 */
const t = (key, params) => {
  const dict = {
    'sidebar.usage.used': '{name} 已占用 {pct}%',
    'sidebar.usage.pctOnly': '{pct}%',
    'sidebar.usage.unmounted': '{name} 未挂载',
    'sidebar.usage.unknown': '{name} 占用未知',
    'sidebar.usage.loading': '读取内存盘用量…',
    'sidebar.panel.fallback': '内存盘',
  }
  const text = dict[key] ?? key
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
}

test('文案：挂载中给出卷名与百分比', () => {
  const { usageText } = compile()(makeReact().React, node)
  assert.equal(usageText(t, { name: 'DSHTmp', mounted: true, pct: 42 }, true), 'DSHTmp 已占用 42%')
  assert.equal(usageText(t, { name: 'DSHTmp', mounted: true, pct: 0 }, true), 'DSHTmp 已占用 0%')
})

test('文案：折叠成窄条时只给百分比，省出图标位置', () => {
  const { usageText } = compile()(makeReact().React, node)
  assert.equal(usageText(t, { name: 'DSHTmp', mounted: true, pct: 42 }, false), '42%')
})

test('文案：未挂载与测量失败分开说，都不假装 0%', () => {
  const { usageText } = compile()(makeReact().React, node)
  assert.equal(usageText(t, { name: 'DSHTmp', mounted: false, pct: 0 }, true), 'DSHTmp 未挂载')
  assert.equal(usageText(t, { name: 'DSHTmp', mounted: false, pct: 0, error: 'statfs EPERM' }, true), 'DSHTmp 占用未知')
})

test('文案：还没有快照时说明在读取，而不是显示 0%', () => {
  const { usageText } = compile()(makeReact().React, node)
  assert.equal(usageText(t, null, true), '读取内存盘用量…')
})

test('文案：卷名缺失时退回挂载点，再退回通用名', () => {
  const { usageText } = compile()(makeReact().React, node)
  assert.equal(usageText(t, { name: '', mount: '/Volumes/DSHTmp', mounted: true, pct: 7 }, true), '/Volumes/DSHTmp 已占用 7%')
  assert.equal(usageText(t, { name: '', mount: '', mounted: true, pct: 7 }, true), '内存盘 已占用 7%')
})

/** 造一个只够本测试用的 fake window / document。 */
function fakeHost() {
  const timers = []
  const listeners = new Map()
  const doc = {
    visibilityState: 'visible',
    addEventListener(type, handler) { listeners.set(type, handler) },
    removeEventListener(type) { listeners.delete(type) },
  }
  const view = {
    setInterval(fn, ms) { timers.push({ fn, ms }); return timers.length },
    clearInterval(id) { const entry = timers[id - 1]; if (entry) entry.cleared = true },
  }
  return { view, doc, timers, listeners }
}

/** 装一个假的 window / document / fetch，返回还原函数。 */
function installGlobals(host, handler) {
  const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = host.view
  globalThis.document = host.doc
  // handler 抛错 = 网络层失败（真实 fetch 就是这样 reject 的）；readJson 只容忍
  // "响应到了但正文不是 JSON"，不容忍请求本身失败。
  globalThis.fetch = async (url) => {
    const payload = await handler(url)
    return { ok: true, status: 200, json: async () => payload }
  }
  return () => {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
  }
}

/** 跑一遍组件登记过的 effect，清理函数记到 mount.cleanups。 */
async function runEffects(mount) {
  mount.started = true
  for (const effect of mount.effects) {
    const cleanup = effect()
    if (typeof cleanup === 'function') mount.cleanups.push(cleanup)
  }
  await flush()
}

/** 让已排队的 Promise 走完。 */
async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

test('轮询：挂载后立刻拉一次，间隔接近实时', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageTrailing, USAGE_POLL_MS, ROUTE_USAGE } = compile()(React, node)
  const host = fakeHost()
  const calls = []
  const restore = installGlobals(host, async (url) => {
    calls.push(url)
    return { name: 'DSHTmp', mounted: true, pct: 42 }
  })
  try {
    mount.cursor = 0
    SidebarUsageTrailing({ wide: true, t })
    assert.ok(USAGE_POLL_MS <= 5000, `轮询间隔应接近实时，实际 ${USAGE_POLL_MS}ms`)
    await runEffects(mount)
    assert.deepEqual(calls, [ROUTE_USAGE], '挂载时应立刻拉一次')
    assert.equal(host.timers.length, 1, '应起一个轮询定时器')
  } finally {
    restore()
  }
})

test('轮询：定时器到点再拉，隐藏时跳过，回到可见立刻补一次，卸载清干净', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageTrailing } = compile()(React, node)
  const host = fakeHost()
  const calls = []
  const restore = installGlobals(host, async (url) => {
    calls.push(url)
    return { name: 'DSHTmp', mounted: true, pct: calls.length }
  })
  try {
    mount.cursor = 0
    SidebarUsageTrailing({ wide: true, t })
    await runEffects(mount)
    const timer = host.timers[0]
    timer.fn()
    await flush()
    assert.equal(calls.length, 2, '定时器到点应再拉一次')
    host.doc.visibilityState = 'hidden'
    timer.fn()
    await flush()
    assert.equal(calls.length, 2, '页面隐藏时不该请求')
    host.doc.visibilityState = 'visible'
    const onVisible = host.listeners.get('visibilitychange')
    assert.equal(typeof onVisible, 'function', '应监听 visibilitychange')
    onVisible()
    await flush()
    assert.equal(calls.length, 3, '回到可见应立即补一次')
    assert.equal(mount.cleanups.length, 1, 'effect 应返回清理函数')
    mount.cleanups[0]()
    assert.equal(timer.cleared, true, '卸载应清掉定时器')
    assert.equal(host.listeners.size, 0, '卸载应移除监听')
  } finally {
    restore()
  }
})

test('渲染：拿到快照后这一行显示「卷名 已占用 百分比」', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageTrailing } = compile()(React, node)
  const host = fakeHost()
  const restore = installGlobals(host, async () => ({ name: 'DSHTmp', mounted: true, pct: 42 }))
  try {
    mount.cursor = 0
    assert.match(textOf(SidebarUsageTrailing({ wide: true, t })), /读取内存盘用量/)
    await runEffects(mount)
    mount.cursor = 0
    assert.equal(textOf(SidebarUsageTrailing({ wide: true, t })), 'DSHTmp 已占用 42%')
    mount.cursor = 0
    assert.equal(textOf(SidebarUsageTrailing({ wide: false, t })), '42%')
  } finally {
    restore()
  }
})

test('渲染：请求失败时保留上一次的数，不把 0% 写给用户', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageTrailing } = compile()(React, node)
  const host = fakeHost()
  let fail = false
  const restore = installGlobals(host, async () => {
    if (fail) throw new Error('network down')
    return { name: 'DSHTmp', mounted: true, pct: 42 }
  })
  try {
    mount.cursor = 0
    SidebarUsageTrailing({ wide: true, t })
    await runEffects(mount)
    fail = true
    host.timers[0].fn()
    await flush()
    mount.cursor = 0
    assert.equal(textOf(SidebarUsageTrailing({ wide: true, t })), 'DSHTmp 已占用 42%', '失败时保留旧值')
  } finally {
    restore()
  }
})

test('图标：给的是当前 size 的纯装饰 svg，不吃 aria 名字', () => {
  const { React } = makeReact()
  const { SidebarUsageIcon } = compile()(React, node)
  const tree = SidebarUsageIcon({ size: 16, active: false })
  assert.equal(tree.tag, 'svg')
  assert.equal(tree.props.width, 16)
  assert.equal(tree.props.height, 16)
  assert.equal(tree.props['aria-hidden'], 'true', '侧栏负责无障碍名字，图标必须装饰化')
})

test('开关：关闭时不注册任何 slot', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({ sidebarUsage: false }) })
  usage.sync({ sidebarUsage: false })
  assert.deepEqual(ctx.registered, [], '关掉后侧栏不该出现这一行')
  usage.dispose()
})

test('开关：打开时注册行 / 行尾 / 主面板三个 slot，id 与 key 指向同一面板', () => {
  const { React } = makeReact()
  const { createSidebarUsage, SIDEBAR_PANEL_ID } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({ sidebarUsage: true }) })
  usage.sync({ sidebarUsage: true })
  const names = ctx.registered.map((entry) => entry.options.name).sort()
  assert.deepEqual(names, ['main', 'sidebar.panellist', 'sidebar.panellist.trailing'])
  const row = ctx.registered.find((entry) => entry.options.name === 'sidebar.panellist')
  assert.equal(row.options.id, SIDEBAR_PANEL_ID, '列表 id 就是面板 id')
  const main = ctx.registered.find((entry) => entry.options.name === 'main')
  assert.equal(main.options.key, SIDEBAR_PANEL_ID, 'main 的 key 必须与列表 id 相同，否则点行会抛')
  const trailing = ctx.registered.find((entry) => entry.options.name === 'sidebar.panellist.trailing')
  assert.equal(trailing.options.id, SIDEBAR_PANEL_ID, '行尾内容与面板同 id 才会落在这一行')
  for (const entry of ctx.registered) {
    assert.equal(typeof entry.component, 'function', `${entry.options.name} 必须有组件`)
  }
  usage.dispose()
})

test('开关：关掉时把三个注册都撤掉，再打开能装回来', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({ sidebarUsage: true }) })
  usage.sync({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 3)
  usage.sync({ sidebarUsage: false })
  assert.equal(ctx.registered.length, 0, '关掉时应撤掉注册')
  assert.equal(ctx.disposed.length, 3)
  usage.sync({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 3, '再打开应重新注册')
  usage.dispose()
  assert.equal(ctx.registered.length, 0)
})

test('开关：重复 sync 同一状态不会重复注册', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({ sidebarUsage: true }) })
  usage.sync({ sidebarUsage: true })
  usage.sync({ sidebarUsage: true })
  usage.sync({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 3, '同一状态重复 sync 不该反复装拆')
  usage.dispose()
})

test('开关：配置里没有这个字段时按默认打开处理', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({}) })
  usage.sync({})
  assert.equal(ctx.registered.length, 3)
  usage.dispose()
})

test('配置订阅：表单推送新值后自动装拆', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const form = formWith({ sidebarUsage: true })
  const usage = createSidebarUsage(ctx, { t, form })
  usage.start()
  assert.equal(ctx.registered.length, 3, 'start 应按当前配置装上')
  form.push({ sidebarUsage: false })
  assert.equal(ctx.registered.length, 0, '表单推送关闭后应撤掉')
  form.push({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 3, '表单推送打开后应装回')
  usage.dispose()
  assert.equal(ctx.registered.length, 0)
})

/** 记录注册与注销的假 ctx。 */
function fakeCtx() {
  const registered = []
  const disposed = []
  return {
    registered,
    disposed,
    slots: {
      inject(name, callback) {
        const dispose = callback()
        return () => {
          disposed.push(name)
          if (typeof dispose === 'function') dispose()
        }
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {
          const index = registered.findIndex((entry) => entry.options === options)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
  }
}

/** 假配置表单：getSnapshot 给当前值，push 模拟 Host 推送。 */
function formWith(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    push(next) {
      Object.assign(value, next)
      for (const listener of listeners) listener()
    },
  }
}
