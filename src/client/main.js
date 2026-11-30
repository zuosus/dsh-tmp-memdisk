/**
 * 入口：把整份产物注册进浏览器的 client module system。
 *
 * 模块 id 必须等于包名，`plugins.row.config` / `plugins.bundle.config` 的 key
 * 分别用 `<包名>#<行 id>` 与包名。工厂只拿 `require`，本文件之外的所有片段
 * （copy / util / styles / hooks / components）已由构建脚本拼接进同一作用域。
 */
window.__ModuleLoader__.load({
  id: PACKAGE_NAME,
  factory(require) {
    React = require('react')
    h = React.createElement

    /**
     * slot 入口：summary 只给一行说明，page 给完整卡片。
     * props.form 由插件管理器为行配置页直接传入；bundle 配置页不传，退回共享表单。
     */
    function ConfigEntry(props) {
      if (props.view === 'summary') return h('span', { className: 'dstg-summary' }, props.t('summary'))
      return h(ConfigCard, { t: props.t, form: props.form })
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        // 同一命名空间重复注册会抛错；那样整张卡片（样式与 slot）都不会挂上，
        // 所以这里吞掉冲突、让 makeT 的本地字典兜底。
        ctx.effect(() => {
          try {
            return ctx.locale.register(NS, DICT)
          } catch {
            return () => {}
          }
        }, 'tmpguard: dictionaries')
        const t = makeT(ctx.locale.bind(NS))
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          ensureStyles(STYLE_ID, CSS)
          return () => {
            const element = document.getElementById(STYLE_ID)
            if (element !== null) element.remove()
          }
        }, 'tmpguard: styles')
        // bundle 配置页不传 form（见插件管理器的 renderSlot 调用），退回共享表单；
        // 行配置页由管理器直接传入 { state, mutate }。
        let cachedForm
        let formResolved = false
        const fallbackForm = () => {
          if (!formResolved) {
            formResolved = true
            try {
              cachedForm = ctx.configForms !== undefined && ctx.configForms !== null
                && typeof ctx.configForms.get === 'function'
                ? ctx.configForms.get(PLUGIN_ID)
                : undefined
            } catch {
              cachedForm = undefined
            }
          }
          return cachedForm
        }
        const render = (props) => h(ConfigEntry, {
          view: props.view,
          form: props.form ?? fallbackForm(),
          t,
        })
        /** 一个 slot 一个 key；用 ctx.effect 管注册与销毁。 */
        const register = (slot, key, label) => ctx.effect(
          () => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key, locale: NS }, render)),
          label,
        )
        register(ROW_SLOT, ROW_KEY, 'tmpguard: row config')
        register(BUNDLE_SLOT, PACKAGE_NAME, 'tmpguard: bundle config')

        // 侧栏那一行：开关在配置页上，改完立刻装/拆，不需要重载插件。
        ctx.effect(() => {
          const usage = createSidebarUsage(ctx, { t, form: fallbackForm })
          const stop = typeof usage.start === 'function' ? usage.start() : () => {}
          return () => {
            if (typeof stop === 'function') stop()
            usage.dispose()
          }
        }, 'tmpguard: sidebar usage')
      },
    }
  },
})
