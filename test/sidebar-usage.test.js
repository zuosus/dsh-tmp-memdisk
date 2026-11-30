/**
 * 侧栏用量行的行为测试。
 *
 * 这一行是「{卷名} 已占用 {百分比}」这条需求的唯一载体，所以断言落在行为上，
 * 不用「源码里有这个字符串」代替：
 *   * 座位：注册在 `sidebar.footer.action`（Workspaces 区块之后、Settings 之前），
 *     不是 Workspaces 上方的 `sidebar.panellist`，也不注册任何可点面板；
 *   * 文案：挂载中给百分比，未挂载与读取失败各说各的；
 *   * 轮询：挂载立刻拉一次，之后按短间隔拉，页面隐藏时跳过，卸载时清定时器；
 *   * 开关：sidebarUsage 关掉时不注册，打开时注册，配置推送变化时跟着装拆。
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
return { createSidebarUsage, usageText, SidebarUsageRow, SIDEBAR_ROW_ID, USAGE_POLL_MS, ROUTE_USAGE }`)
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
  const { SidebarUsageRow, USAGE_POLL_MS, ROUTE_USAGE } = compile()(React, node)
  const host = fakeHost()
  const calls = []
  const restore = installGlobals(host, async (url) => {
    calls.push(url)
    return { name: 'DSHTmp', mounted: true, pct: 42 }
  })
  try {
    mount.cursor = 0
    SidebarUsageRow({ wide: true, t })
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
  const { SidebarUsageRow } = compile()(React, node)
  const host = fakeHost()
  const calls = []
  const restore = installGlobals(host, async (url) => {
    calls.push(url)
    return { name: 'DSHTmp', mounted: true, pct: calls.length }
  })
  try {
    mount.cursor = 0
    SidebarUsageRow({ wide: true, t })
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
  const { SidebarUsageRow } = compile()(React, node)
  const host = fakeHost()
  const restore = installGlobals(host, async () => ({ name: 'DSHTmp', mounted: true, pct: 42 }))
  try {
    mount.cursor = 0
    assert.match(textOf(SidebarUsageRow({ wide: true, t })), /读取内存盘用量/)
    await runEffects(mount)
    mount.cursor = 0
    assert.equal(textOf(SidebarUsageRow({ wide: true, t })), 'DSHTmp 已占用 42%')
    mount.cursor = 0
    assert.equal(textOf(SidebarUsageRow({ wide: false, t })), '42%')
  } finally {
    restore()
  }
})

test('渲染：这一行不可点——没有按钮、没有链接、没有点击处理', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageRow } = compile()(React, node)
  const host = fakeHost()
  const restore = installGlobals(host, async () => ({ name: 'DSHTmp', mounted: true, pct: 42 }))
  try {
    mount.cursor = 0
    SidebarUsageRow({ wide: true, t })
    await runEffects(mount)
    mount.cursor = 0
    const tree = SidebarUsageRow({ wide: true, t })
    assert.equal(tree.tag, 'div', '用普通容器，不是 button')
    assert.equal(tree.props.onClick, undefined, '不该有点击处理')
    assert.equal(tree.props.href, undefined, '不该是链接')
    assert.equal(tree.props.role, 'status', '纯状态文本，不是可交互控件')
    assert.equal(tree.props.tabIndex, undefined, '不进 tab 序列')
  } finally {
    restore()
  }
})

test('渲染：窄条悬停能看到完整句子', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageRow } = compile()(React, node)
  const host = fakeHost()
  const restore = installGlobals(host, async () => ({ name: 'DSHTmp', mounted: true, pct: 42 }))
  try {
    mount.cursor = 0
    SidebarUsageRow({ wide: false, t })
    await runEffects(mount)
    mount.cursor = 0
    const tree = SidebarUsageRow({ wide: false, t })
    assert.equal(textOf(tree), '42%', '窄条只显示百分比')
    assert.equal(tree.props.title, 'DSHTmp 已占用 42%', '悬停给出完整句子')
  } finally {
    restore()
  }
})

test('渲染：请求失败时保留上一次的数，不把 0% 写给用户', async () => {
  const { React, mount } = makeReact()
  const { SidebarUsageRow } = compile()(React, node)
  const host = fakeHost()
  let fail = false
  const restore = installGlobals(host, async () => {
    if (fail) throw new Error('network down')
    return { name: 'DSHTmp', mounted: true, pct: 42 }
  })
  try {
    mount.cursor = 0
    SidebarUsageRow({ wide: true, t })
    await runEffects(mount)
    fail = true
    host.timers[0].fn()
    await flush()
    mount.cursor = 0
    assert.equal(textOf(SidebarUsageRow({ wide: true, t })), 'DSHTmp 已占用 42%', '失败时保留旧值')
  } finally {
    restore()
  }
})

test('座位：注册在 sidebar.footer.action（Workspaces 下方），不占 Workspaces 上方的面板行', () => {
  const { React } = makeReact()
  const { createSidebarUsage, SIDEBAR_ROW_ID } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({ sidebarUsage: true }) })
  usage.sync({ sidebarUsage: true })
  const names = ctx.registered.map((entry) => entry.options.name)
  assert.deepEqual(names, ['sidebar.footer.action'], '只注册底部那一行')
  assert.equal(ctx.registered[0].options.id, SIDEBAR_ROW_ID)
  assert.equal(typeof ctx.registered[0].component, 'function')
  // 关键回归：绝不能回到 Workspaces 上方的面板行
  assert.ok(!names.includes('sidebar.panellist'), '不该注册面板行（那在 Workspaces 上方）')
  assert.ok(!names.includes('sidebar.panellist.trailing'), '不该注册行尾内容')
  assert.ok(!names.includes('main'), '不可点的一行不该有主面板')
  usage.dispose()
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

test('开关：关掉时撤掉注册，再打开能装回来', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({ sidebarUsage: true }) })
  usage.sync({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 1)
  usage.sync({ sidebarUsage: false })
  assert.equal(ctx.registered.length, 0, '关掉时应撤掉注册')
  usage.sync({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 1, '再打开应重新注册')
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
  assert.equal(ctx.registered.length, 1, '同一状态重复 sync 不该反复装拆')
  usage.dispose()
})

test('开关：配置里没有这个字段时按默认打开处理', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const usage = createSidebarUsage(ctx, { t, form: formWith({}) })
  usage.sync({})
  assert.equal(ctx.registered.length, 1)
  usage.dispose()
})

test('配置订阅：表单推送新值后自动装拆', () => {
  const { React } = makeReact()
  const { createSidebarUsage } = compile()(React, node)
  const ctx = fakeCtx()
  const form = formWith({ sidebarUsage: true })
  const usage = createSidebarUsage(ctx, { t, form })
  usage.start()
  assert.equal(ctx.registered.length, 1, 'start 应按当前配置装上')
  form.push({ sidebarUsage: false })
  assert.equal(ctx.registered.length, 0, '表单推送关闭后应撤掉')
  form.push({ sidebarUsage: true })
  assert.equal(ctx.registered.length, 1, '表单推送打开后应装回')
  usage.dispose()
  assert.equal(ctx.registered.length, 0)
})

/** 记录注册与注销的假 ctx。 */
function fakeCtx() {
  const registered = []
  return {
    registered,
    slots: {
      inject(name, callback) {
        const dispose = callback()
        return () => {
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
