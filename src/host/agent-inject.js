/**
 * 活跃 Agent 登记与 prompt 注入。
 *
 * 用 agent/created / agent/disposed 生命周期登记 handle；注入走 agent.inject()
 * 这一已有的日志通道（identified user message），不会唤醒 driver、不会打断
 * 用户手头的工作。插件卸载或会话销毁时解绑。
 *
 * DSH 的 initiator scope 是 process-local 的，定时器里拿不到「造成激增的
 * Agent」，所以第一版注入给所有活跃 Agent，并在文档里说明这个限制。
 */

/**
 * @param {{ ctx?: object }} options
 */
export function createAgentNotifier({ ctx } = {}) {
  /** @type {Map<unknown, object>} handle -> agent */
  const agents = new Map()
  let disposed = false

  /** 登记一个 agent handle（由 agent/created 监听调用）。 */
  function track(handle) {
    if (disposed || !handle || typeof handle !== 'object') return
    const agent = handle.agent || (typeof handle.inject === 'function' ? handle : null)
    if (agent && typeof agent.inject === 'function') agents.set(handle, agent)
  }

  /** 会话销毁时移除。 */
  function untrack(handle) {
    agents.delete(handle)
  }

  /**
   * 让 DSH 自己管理生命周期：注册 agent/created 与 agent/disposed。
   * 监听挂在 agent.ctx 上不适用于此场景——我们要从插件侧看到所有会话，
   * 因此用 ctx.on 监听全局事件，并在 dispose() 时一并解绑。
   * @returns {() => void} disposer
   */
  function attachLifecycle() {
    if (!ctx || typeof ctx.on !== 'function') return () => {}
    const offCreated = ctx.on('agent/created', (payload) => {
      const handle = payload && (payload.handle || payload.agent)
      if (handle) track(handle)
    })
    const offDisposed = ctx.on('agent/disposed', (payload) => {
      const handle = payload && (payload.handle || payload.agent)
      if (handle) untrack(handle)
    })
    return () => {
      if (typeof offCreated === 'function') offCreated()
      if (typeof offDisposed === 'function') offDisposed()
    }
  }

  /**
   * 注入给所有活跃 Agent。单个失败不影响其它；返回成功注入的数量。
   * @param {{ text: string }} payload
   * @returns {number}
   */
  function injectAll(payload) {
    if (disposed || !payload || typeof payload.text !== 'string' || payload.text === '') return 0
    let count = 0
    for (const agent of [...agents.values()]) {
      try {
        agent.inject({
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: payload.text }],
        })
        count += 1
      } catch {
        /* 单个 Agent 已销毁或注入失败，不影响其它 */
      }
    }
    return count
  }

  function dispose() {
    disposed = true
    agents.clear()
  }

  return { track, untrack, attachLifecycle, injectAll, dispose, get size() { return agents.size } }
}
