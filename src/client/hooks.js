// ---- hooks ----
/**
 * 订阅一份配置表单，返回用于渲染的快照和写入函数。
 *
 * 行配置页拿到的 form 是 `{ state, mutate }`：没有 subscribe，写入成功后页面
 * 拿不到新快照，控件会先弹回旧值。对这种形状在本地叠一层"刚写进去的值"
 * （见 util.js 的 mergeLocal），Host 的 revision 一变就撤掉；`getSnapshot` /
 * `subscribe` 形状本来就能收到推送，不再叠覆盖，避免双重回声。
 */
function useConfigSnapshot(form) {
  const [snapshot, setSnapshot] = React.useState(() => readSnapshot(form))
  const [local, setLocal] = React.useState(emptyLocal)
  const echo = needsLocalEcho(form)
  React.useEffect(() => {
    const apply = () => {
      setSnapshot((previous) => {
        const next = readSnapshot(form)
        return sameSnapshot(previous, next) ? previous : next
      })
    }
    apply()
    if (form !== undefined && form !== null && typeof form.subscribe === 'function') {
      let dispose
      try {
        dispose = form.subscribe(apply)
      } catch {
        dispose = undefined
      }
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    }
    return undefined
  }, [form])
  // revision 前进说明 Host 已经确认过这一轮写入：撤掉基于旧版本的本地覆盖。
  const revision = snapshotRevision(snapshot)
  React.useEffect(() => {
    if (!echo) return
    setLocal((previous) => pruneLocal(previous, revision))
  }, [echo, revision])
  const write = React.useCallback((field, value) => {
    const accepted = writeField(form, field, value)
    // 不可写时不许假装写成功，也不留覆盖。
    if (!echo || !isEditable(snapshot)) return accepted
    const baseRevision = snapshotRevision(snapshot)
    setLocal((previous) => applyLocalWrite(previous, field, value, baseRevision))
    void accepted.then((ok) => {
      // 写入失败：立刻撤掉这个字段的覆盖，界面回到 Host 的值。
      if (!ok) setLocal((previous) => dropLocalField(previous, field))
    })
    return accepted
  }, [echo, form, snapshot])
  return { snapshot: echo ? mergeLocal(snapshot, local) : snapshot, write }
}
/**
 * 状态快照 + 手动检查。
 *
 * 挂载时拉一次，之后每 15 秒拉一次（页面隐藏时跳过）；卸载时清掉定时器
 * 并丢弃未完成请求的结果。
 */
function useGuardState() {
  const [state, setState] = React.useState({ status: 'loading', data: null, error: null })
  const [run, setRun] = React.useState({ running: false, result: null, error: null })
  const [creating, setCreating] = React.useState({ running: false, result: null, error: null })
  const alive = React.useRef(true)
  const reading = React.useRef(false)
  const checking = React.useRef(false)
  const creatingRef = React.useRef(false)
  const refresh = React.useCallback(async () => {
    if (reading.current) return
    reading.current = true
    try {
      const data = await readJson(ROUTE_STATE)
      if (!alive.current) return
      setState({ status: 'ready', data, error: null })
    } catch (error) {
      if (!alive.current) return
      const message = messageOf(error)
      setState((previous) => ({
        status: previous.data === null ? 'unavailable' : 'stale',
        data: previous.data,
        error: message,
      }))
    } finally {
      reading.current = false
    }
  }, [])
  const runNow = React.useCallback(async () => {
    if (checking.current) return
    checking.current = true
    setRun({ running: true, result: null, error: null })
    try {
      const result = await readJson(ROUTE_RUN, { method: 'POST' })
      if (!alive.current) return
      const failure = result !== null && typeof result === 'object'
        && typeof result.error === 'string' && result.error !== '' ? result.error : null
      setRun({ running: false, result: failure === null ? result : null, error: failure })
      await refresh()
    } catch (error) {
      if (!alive.current) return
      setRun({ running: false, result: null, error: messageOf(error) })
    } finally {
      checking.current = false
    }
  }, [refresh])
  /** 手动用配置好的模型调查并清理磁盘溢出目录。 */
  const [cleanSpill, setCleanSpill] = React.useState({ running: false, result: null, error: null })
  const cleaningSpill = React.useRef(false)
  const cleanSpillNow = React.useCallback(async () => {
    if (cleaningSpill.current) return
    cleaningSpill.current = true
    setCleanSpill({ running: true, result: null, error: null })
    try {
      const result = await readJson(ROUTE_CLEAN_SPILL_AI, { method: 'POST' })
      if (!alive.current) return
      const failure = result !== null && typeof result === 'object'
        && typeof result.error === 'string' && result.error !== '' ? result.error : null
      setCleanSpill({ running: false, result: failure === null ? result : null, error: failure })
      await refresh()
    } catch (error) {
      if (!alive.current) return
      setCleanSpill({ running: false, result: null, error: messageOf(error) })
    } finally {
      cleaningSpill.current = false
    }
  }, [refresh])
  /** 按容量创建一块 memdisk；成功后立刻刷新状态，让列表出现新卷。 */
  const createMemdisk = React.useCallback(async (sizeMb, name) => {
    if (creatingRef.current) return
    creatingRef.current = true
    setCreating({ running: true, result: null, error: null })
    try {
      const payload = { sizeMb }
      if (typeof name === 'string' && name !== '') payload.name = name
      const result = await readJson(ROUTE_MEMDISK_CREATE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!alive.current) return
      const failure = result !== null && typeof result === 'object'
        && typeof result.error === 'string' && result.error !== '' ? result.error : null
      setCreating({ running: false, result: failure === null ? result : null, error: failure })
      await refresh()
      return result
    } catch (error) {
      if (!alive.current) return
      setCreating({ running: false, result: null, error: messageOf(error) })
    } finally {
      creatingRef.current = false
    }
  }, [refresh])
  React.useEffect(() => {
    alive.current = true
    void refresh()
    const view = typeof window === 'undefined' ? undefined : window
    const doc = typeof document === 'undefined' ? undefined : document
    if (view === undefined || typeof view.setInterval !== 'function') return undefined
    // 页面隐藏时不请求：后台标签页里的轮询只会白烧 CPU 与连接。
    const timer = view.setInterval(() => {
      if (doc !== undefined && doc.visibilityState === 'hidden') return
      void refresh()
    }, POLL_MS)
    const onVisibility = () => {
      if (doc !== undefined && doc.visibilityState === 'visible') void refresh()
    }
    if (doc !== undefined) doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      alive.current = false
      view.clearInterval(timer)
      if (doc !== undefined) doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refresh])
  return { state, run, creating, cleanSpill, refresh, runNow, cleanSpillNow, createMemdisk }
}
