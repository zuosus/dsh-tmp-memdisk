/**
 * 活跃 Agent 注册与 prompt 注入：只注入不唤醒，随会话销毁解绑，插件卸载全清。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentNotifier } from '../src/host/agent-inject.js'

function fakeCtx() {
  const handlers = new Map()
  return {
    handlers,
    on(name, fn) {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
      return () => {
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    async emit(name, payload) {
      for (const fn of [...(handlers.get(name) || [])]) await fn(payload)
    },
  }
}

function fakeHandle(id) {
  const injected = []
  return {
    id,
    injected,
    agent: {
      inject(message) {
        injected.push(message)
      },
    },
  }
}

test('没有活跃 Agent 时注入不抛错，返回 0', () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  assert.equal(notifier.injectAll({ text: 'hello' }), 0)
})

test('agent/created 登记后，注入给所有活跃 Agent，且只 inject 不 followup', () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  // created 事件返回 handle 或携带 agent 字段
  notifier.track(a)
  notifier.track(b)
  const count = notifier.injectAll({ text: 'clean up' })
  assert.equal(count, 2)
  for (const h of [a, b]) {
    assert.equal(h.injected.length, 1)
    const msg = h.injected[0]
    assert.equal(msg.role, 'user')
    assert.deepEqual(msg.source, { kind: 'user' })
    assert.equal(msg.content[0].type, 'text')
    assert.match(msg.content[0].text, /clean up/)
    assert.equal(typeof h.agent.followup, 'undefined', '不能唤醒模型')
  }
})

test('disposed 的 Agent 不再收到注入', () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  const a = fakeHandle('a')
  notifier.track(a)
  notifier.untrack(a)
  assert.equal(notifier.injectAll({ text: 'x' }), 0)
  assert.equal(a.injected.length, 0)
})

test('同一个 Agent 重复 track 只注入一次', () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  const a = fakeHandle('a')
  notifier.track(a)
  notifier.track(a)
  assert.equal(notifier.injectAll({ text: 'x' }), 1)
  assert.equal(a.injected.length, 1)
})

test('inject 抛错的 Agent 不影响其它 Agent', () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  const bad = fakeHandle('bad')
  bad.agent.inject = () => { throw new Error('boom') }
  const good = fakeHandle('good')
  notifier.track(bad)
  notifier.track(good)
  assert.equal(notifier.injectAll({ text: 'x' }), 1)
  assert.equal(good.injected.length, 1)
})

test('dispose 清空所有注册，之后注入无效', () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  const a = fakeHandle('a')
  notifier.track(a)
  notifier.dispose()
  assert.equal(notifier.injectAll({ text: 'x' }), 0)
  assert.equal(a.injected.length, 0)
})

test('attachLifecycle 在 agent/created/disposed 上自动登记与移除', async () => {
  const ctx = fakeCtx()
  const notifier = createAgentNotifier({ ctx })
  const off = notifier.attachLifecycle()
  const a = fakeHandle('a')
  await ctx.emit('agent/created', { agent: a })
  assert.equal(notifier.size, 1, 'created 应登记')
  await ctx.emit('agent/disposed', { agent: a })
  assert.equal(notifier.size, 0, 'disposed 应移除')
  off()
  await ctx.emit('agent/created', { agent: fakeHandle('b') })
  assert.equal(notifier.size, 0, '解绑后 created 不再生效')
})
