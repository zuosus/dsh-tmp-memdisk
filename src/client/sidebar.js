// ---- 侧栏用量行 ----
/**
 * 侧栏最下方那一行「{卷名} 已占用 {百分比}」。
 *
 * 落在哪：`sidebar.panellist` 是侧栏导航里的面板行列表，"更多（More）"紧跟在
 * 这些行之后。所以注册一行面板 = 正好在 More 上方。为它再注册同一 id 的
 * `sidebar.panellist.trailing`：那个位置是行尾的非交互内联内容，正好放实时
 * 百分比，且它自己重渲染不会带动整行。
 *
 * 为什么不用 `sidebar.workspaces` / `sidebar.footer.action`：前者被工作区浏览器
 * 占着，后者在 Settings 下方（More 之后），都不是"More 上面"这个位置。
 *
 * 为什么还要注册 `main`：面板行是可点的按钮，点它会 selectPanel(id)，而
 * 布局对没有 main 注册的 id 会直接抛错。所以同一 id 必须有一个主面板；这里
 * 直接复用配置卡片（就是配置页那张），点一下就到达设置与运行状态。
 */

/** 面板 id：侧栏行、行尾内容、主面板三处共用的键。 */
const SIDEBAR_PANEL_ID = 'tmpguard'
/** 面板行的排序值：给得足够大，保证排在其它插件行之后、More 之前。 */
const SIDEBAR_PANEL_ORDER = 900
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

/** 行首图标：一块填充着当前水位的圆角方块，纯装饰（侧栏自己给无障碍名字）。 */
function SidebarUsageIcon(props) {
  const size = Number.isFinite(Number(props.size)) ? Number(props.size) : 16
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
  }, [
    h('rect', {
      key: 'box',
      x: 1.75,
      y: 1.75,
      width: 12.5,
      height: 12.5,
      rx: 3.25,
      stroke: 'currentColor',
      strokeWidth: 1.5,
      opacity: 0.55,
    }),
    h('rect', { key: 'fill', x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.75, fill: 'currentColor' }),
  ])
}

/** 行尾的实时百分比（展开时含卷名）。 */
function SidebarUsageTrailing(props) {
  const state = useUsageSnapshot()
  const wide = props.wide !== false
  const text = usageText(props.t, state.data, wide)
  const alert = state.status === 'unavailable'
  return h('span', {
    className: 'dstg-side-usage',
    'data-state': alert ? 'error' : state.data !== null && state.data.mounted === true ? 'ok' : 'idle',
  }, text)
}

/** 点这一行打开的主面板：直接复用配置卡片。 */
function SidebarUsagePage(props) {
  return h(ConfigCard, { t: props.t, form: props.form })
}

/**
 * 侧栏行的注册管理。
 *
 * `sidebarUsage` 是配置页上的开关，改完要立刻生效，不需要重载插件。slot 注册
 * 本身是 effect，不能中途"改参数"，所以这里自己做装拆：状态没变就不动，
 * 变了就整组撤掉再装。
 *
 * @param {object} ctx 插件上下文（用 ctx.slots）
 * @param {{ t: Function, form: () => object | undefined }} options
 */
function createSidebarUsage(ctx, { t, form }) {
  /** form 既可能是取句柄的函数（bundle 配置页没有 props.form），也可能是句柄本身。 */
  const handle = () => (typeof form === 'function' ? form() : form)
  /** 当前是否装着，以及装的是哪一份（避免重复装拆）。 */
  let mounted = null
  const unmount = () => {
    if (mounted === null) return
    const disposers = mounted
    mounted = null
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* 单条撤不掉不该拦住其余 */
      }
    }
  }
  const mount = () => {
    unmount()
    // 组件经包装再注册：slot props 里没有本插件的 t，而文案与主面板的 form
    // 都在这里闭包好了，组件自身不必再猜。
    const page = (props) => h(SidebarUsagePage, { t: typeof props.t === 'function' ? props.t : t, form: handle() })
    const trailing = (props) => h(SidebarUsageTrailing, { ...props, t })
    mounted = [
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: SIDEBAR_PANEL_ID,
        locale: NS,
      }, page)),
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: SIDEBAR_PANEL_ID,
        order: SIDEBAR_PANEL_ORDER,
        locale: NS,
        label: () => t('sidebar.panel.label'),
      }, SidebarUsageIcon)),
      ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
        name: 'sidebar.panellist.trailing',
        id: SIDEBAR_PANEL_ID,
        locale: NS,
      }, trailing)),
    ]
  }
  /** 按一份配置快照对齐装拆。缺字段按默认（打开）处理。 */
  const sync = (value) => {
    const source = asObject(value) ?? {}
    const enabled = unwrap(source.sidebarUsage) !== false
    if (!enabled) {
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
  return {
    sync,
    start,
    dispose: unmount,
  }
}
