// ---- 侧栏用量行 ----
/**
 * 侧栏那一行「{卷名} 已占用 {百分比}」。
 *
 * 落在哪：`sidebar.footer.action` 是侧栏底部 Settings 上方的一行区域——它排在
 * Workspaces 区块之后、Settings 之前，正是用户说的"Workspaces 下面"。这个槽位
 * 是 list + 普通容器（不是按钮），所以这一行天然不可点击，只用来显示一句话，
 * 不会多出一个能选中的面板。
 *
 * 为什么不用 `sidebar.panellist`：那是 Workspaces 上方的面板行列表，而且每行都是
 * 可点按钮（点了要 selectPanel，还得配 main 面板）。用户明确要"Workspaces 下面
 * 的一行简单信息"，所以那个座位从开始就选错了。
 */

/** 这一行在 footer 列表里的 id。 */
const SIDEBAR_ROW_ID = 'tmpguard'
/**
 * 侧栏轮询间隔。
 *
 * 比配置页的 15 秒快得多，因为这一行是"接近实时"的：它要跟着测试/构建把内存盘
 * 填起来的速度走。代价可控——后端那条接口只做一次 statfs（见 usage-snapshot.js），
 * 有 1.5 秒 TTL 与并发合流，页面隐藏时还不请求。
 */
const USAGE_POLL_MS = 2000

/**
 * 一行的文案。
 *
 * 三种"没有正常数"的情况分开说，绝不把未挂载或读取失败画成 0%——那会让用户
 * 以为内存盘是空的。
 *
 * @param {(key: string, params?: object) => string} t
 * @param {{ name?: string, mount?: string, mounted?: boolean, pct?: number, error?: string } | null} usage
 * @param {boolean} wide 侧栏是否展开；窄条只放得下百分比
 * @returns {string}
 */
function usageText(t, usage, wide) {
  const data = asObject(usage)
  if (data === null) return t('sidebar.usage.loading')
  const name = typeof data.name === 'string' && data.name !== ''
    ? data.name
    : typeof data.mount === 'string' && data.mount !== ''
      ? data.mount
      : t('sidebar.panel.fallback')
  if (data.mounted !== true) {
    return typeof data.error === 'string' && data.error !== ''
      ? t('sidebar.usage.unknown', { name })
      : t('sidebar.usage.unmounted', { name })
  }
  const pct = numberOrZero(data.pct)
  return wide
    ? t('sidebar.usage.used', { name, pct })
    : t('sidebar.usage.pctOnly', { pct })
}

/**
 * 订阅用量快照。
 *
 * 挂载即拉一次，之后就靠定时器；页面隐藏时不请求（后台标签页里轮询只是白烧
 * CPU 与连接），回到可见立刻补一次。失败时保留上一份数据，只把状态标成 stale。
 */
function useUsageSnapshot() {
  const [state, setState] = React.useState({ status: 'loading', data: null, error: null })
  const alive = React.useRef(true)
  const reading = React.useRef(false)
  React.useEffect(() => {
    alive.current = true
    const read = async () => {
      if (reading.current) return
      reading.current = true
      try {
        const data = await readJson(ROUTE_USAGE)
        if (alive.current) setState({ status: 'ready', data, error: null })
      } catch (error) {
        if (alive.current) {
          setState((previous) => ({
            status: previous.data === null ? 'unavailable' : 'stale',
            data: previous.data,
            error: messageOf(error),
          }))
        }
      } finally {
        reading.current = false
      }
    }
    void read()
    const view = typeof window === 'undefined' ? undefined : window
    const doc = typeof document === 'undefined' ? undefined : document
    if (view === undefined || typeof view.setInterval !== 'function') return undefined
    const timer = view.setInterval(() => {
      if (doc !== undefined && doc.visibilityState === 'hidden') return
      void read()
    }, USAGE_POLL_MS)
    const onVisibility = () => {
      if (doc !== undefined && doc.visibilityState === 'visible') void read()
    }
    if (doc !== undefined) doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      alive.current = false
      view.clearInterval(timer)
      if (doc !== undefined) doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  return state
}

/**
 * 侧栏底部那一行。
 *
 * 纯展示：一个 div 包一段文本，没有按钮、没有 href、没有点击处理。`title` 属性
 * 让窄条（只显示百分比）也能悬停看到完整句子。
 */
function SidebarUsageRow(props) {
  const state = useUsageSnapshot()
  const wide = props.wide !== false
  const text = usageText(props.t, state.data, wide)
  const tone = state.status === 'unavailable'
    ? 'error'
    : state.data !== null && state.data.mounted === true ? 'ok' : 'idle'
  return h('div', {
    className: wide ? 'dstg-side-usage' : 'dstg-side-usage dstg-side-usage-rail',
    'data-state': tone,
    title: usageText(props.t, state.data, true),
    role: 'status',
    'aria-live': 'polite',
  }, text)
}

/**
 * 侧栏行的注册管理。
 *
 * `sidebarUsage` 是配置页上的开关，改完要立刻生效，不需要重载插件。slot 注册
 * 本身是 effect，不能中途"改参数"，所以这里自己做装拆：状态没变就不动，
 * 变了就撤掉再装。
 *
 * @param {object} ctx 插件上下文（用 ctx.slots）
 * @param {{ t: Function, form: Function | object }} options
 */
function createSidebarUsage(ctx, { t, form }) {
  /** form 既可能是取句柄的函数（bundle 配置页没有 props.form），也可能是句柄本身。 */
  const handle = () => (typeof form === 'function' ? form() : form)
  /** 当前是否装着（避免重复装拆）。 */
  let mounted = null
  const unmount = () => {
    if (mounted === null) return
    const dispose = mounted
    mounted = null
    try {
      dispose()
    } catch {
      /* 撤不掉不该把异常抛回 effect */
    }
  }
  const mount = () => {
    unmount()
    // 组件经包装再注册：slot props 里没有本插件的 t，在这里闭包好再传进去。
    const row = (props) => h(SidebarUsageRow, { ...props, t })
    mounted = ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: SIDEBAR_ROW_ID,
      locale: NS,
    }, row))
  }
  /** 按一份配置快照对齐装拆。缺字段按默认（打开）处理。 */
  const sync = (value) => {
    const source = asObject(value) ?? {}
    if (unwrap(source.sidebarUsage) === false) {
      unmount()
      return
    }
    if (mounted !== null) return
    mount()
  }
  /**
   * 读一次当前配置并订阅后续变化。
   *
   * 行配置页拿到的 form 只有 `{ state, mutate }`（没有 subscribe），那种形状下
   * 只能读到当下这一份；配置控制器形状（getSnapshot + subscribe）才能跟着变。
   */
  const start = () => {
    const apply = () => sync(readConfigValue(readSnapshot(handle())))
    apply()
    const current = handle()
    if (current !== undefined && current !== null && typeof current.subscribe === 'function') {
      let dispose
      try {
        dispose = current.subscribe(apply)
      } catch {
        dispose = undefined
      }
      if (typeof dispose === 'function') return dispose
    }
    return () => {}
  }
  return { sync, start, dispose: unmount }
}
