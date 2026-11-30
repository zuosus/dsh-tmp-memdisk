// ---- 子组件 ----
/** 一行开关：左侧标题与说明，右侧原生 checkbox（role=switch）。 */
function SwitchRow(props) {
  const controlId = 'dstg-' + props.field
  const hintId = controlId + '-hint'
  return h('div', { className: 'dstg-row' }, [
    h('div', { key: 'text', className: 'dstg-row-text' }, [
      h('label', { key: 'title', className: 'dstg-row-title', htmlFor: controlId }, props.t(props.titleKey)),
      h('div', { key: 'hint', className: 'dstg-hint', id: hintId }, props.t(props.hintKey)),
    ]),
    h('div', { key: 'control', className: 'dstg-row-control' }, [
      h('input', {
        key: 'switch',
        id: controlId,
        className: 'dstg-switch',
        type: 'checkbox',
        role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-describedby': hintId,
        checked: props.checked,
        disabled: props.disabled,
        onChange: (event) => props.onChange(event?.target?.checked === true),
      }),
    ]),
  ])
}
/**
 * 阈值行：数字输入 + 滑块，带 % 后缀。
 *
 * 输入过程中只改本地草稿，失焦 / 回车 / 松开滑块时才提交；提交前夹到
 * 50–99，越界值不会写进配置。
 */
function ThresholdRow(props) {
  const controlId = 'dstg-threshold'
  const hintId = controlId + '-hint'
  const [text, setText] = React.useState(() => String(props.value))
  React.useEffect(() => {
    setText(String(props.value))
  }, [props.value])
  const commit = () => {
    if (String(text).trim() === '') {
      setText(String(props.value))
      return
    }
    const next = clampThreshold(text)
    setText(String(next))
    if (next !== props.value) props.onChange(next)
  }
  return h('div', { className: 'dstg-row' }, [
    h('div', { key: 'text', className: 'dstg-row-text' }, [
      h('label', { key: 'title', className: 'dstg-row-title', htmlFor: controlId }, props.t('threshold.title')),
      h('div', { key: 'hint', className: 'dstg-hint', id: hintId }, props.t('threshold.hint')),
    ]),
    h('div', { key: 'control', className: 'dstg-row-control dstg-row-control-wide' }, [
      h('input', {
        key: 'number',
        id: controlId,
        className: 'dstg-number',
        type: 'number',
        inputMode: 'numeric',
        min: THRESHOLD_MIN,
        max: THRESHOLD_MAX,
        step: 1,
        value: text,
        disabled: props.disabled,
        'aria-describedby': hintId,
        onChange: (event) => setText(event?.target?.value ?? ''),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event?.key === 'Enter') commit()
        },
      }),
      h('span', { key: 'unit', className: 'dstg-unit', 'aria-hidden': 'true' }, '%'),
      h('input', {
        key: 'range',
        className: 'dstg-range',
        type: 'range',
        min: THRESHOLD_MIN,
        max: THRESHOLD_MAX,
        step: 1,
        value: clampThreshold(text),
        disabled: props.disabled,
        'aria-label': props.t('threshold.slider'),
        'aria-describedby': hintId,
        onChange: (event) => setText(String(clampThreshold(event?.target?.value))),
        onPointerUp: commit,
        onKeyUp: commit,
        onBlur: commit,
      }),
    ]),
  ])
}
/** 模型行：跟随当前选择 + 按 provider 用 optgroup 分组的已注册模型。 */
function ModelRow(props) {
  const controlId = 'dstg-model'
  const hintId = controlId + '-hint'
  const groups = groupModels(props.models)
  const model = props.value
  const options = [h('option', { key: '__follow', value: '' }, props.followLabel)]
  // 状态没到 / 目录为空时只有"跟随当前选择"；若配置里已固定了一个模型，
  // 仍把它列出来，否则下拉框会假装配置是"跟随当前选择"。
  if (model !== '' && !catalogHasModel(props.models, model)) {
    options.push(h('option', { key: '__current', value: model }, props.t('model.unknown', { model })))
  }
  for (const group of groups) {
    options.push(h('optgroup', { key: 'provider:' + group.provider, label: group.label },
      group.items.map((item) => h('option', { key: item.value, value: item.value }, item.label))))
  }
  return h('div', { className: 'dstg-row' }, [
    h('div', { key: 'text', className: 'dstg-row-text' }, [
      h('label', { key: 'title', className: 'dstg-row-title', htmlFor: controlId }, props.t('model.title')),
      h('div', { key: 'hint', className: 'dstg-hint', id: hintId }, props.t('model.hint')),
      groups.length === 0
        ? h('div', { key: 'empty', className: 'dstg-hint' }, props.t('model.hintEmpty'))
        : null,
    ]),
    h('div', { key: 'control', className: 'dstg-row-control' }, [
      h('select', {
        key: 'select',
        id: controlId,
        className: 'dstg-select',
        value: model,
        disabled: props.disabled,
        'aria-describedby': hintId,
        onChange: (event) => props.onChange(event?.target?.value ?? ''),
      }, options),
    ]),
  ])
}
/** 只读状态区：水位与进度条、总量/已用、溢出目录、最近一次清理、手动检查。 */
function StatusSection(props) {
  const t = props.t
  const state = props.state
  const runState = props.runState
  const data = asObject(state.data)
  const usage = data === null ? null : asObject(data.usage)
  const guardInfo = data === null ? null : asObject(data.guard)
  const lastRun = data === null ? null : asObject(data.lastRun)
  const cleanState = asObject(props.cleanState) ?? { running: false, result: null, error: null }
  const policyInfo = data === null ? null : asObject(data.policy)
  const policyModel = policyInfo === null ? null : asObject(policyInfo.model)
  const modelName = policyModel !== null
    && typeof policyModel.provider === 'string' && policyModel.provider !== ''
    && typeof policyModel.model === 'string' && policyModel.model !== ''
    ? policyModel.provider + '/' + policyModel.model
    : ''
  const cleanError = typeof cleanState.error === 'string' && cleanState.error !== ''
  const cleanText = cleanError
    ? t('spillAi.error', { message: describeSpillError(t, cleanState.error) })
    : cleanState.result !== null && cleanState.result !== undefined
      ? describeSpillClean(t, cleanState.result)
      : ''
  const cleanDisabled = cleanState.running === true || data === null || modelName === ''
  const rawPct = usage === null ? 0 : Number(usage.pct)
  const pct = Number.isFinite(rawPct) ? Math.min(100, Math.max(0, Math.round(rawPct))) : 0
  // 与引擎判定一致：达到阈值即触发，所以这里用 >= 变警示色。
  const meterState = usage === null ? 'off' : pct >= props.threshold ? 'warn' : 'ok'
  const notices = []
  if (state.status === 'loading') {
    notices.push(h('div', { key: 'loading', className: 'dstg-hint' }, t('status.loading')))
  } else if (state.status === 'unavailable' || state.status === 'stale') {
    const key = state.status === 'unavailable' ? 'status.unavailable' : 'status.stale'
    notices.push(h('div', { key: 'notice', className: 'dstg-hint', role: 'status' },
      t(key, { message: state.error ?? '' })))
  }
  const rows = []
  if (usage !== null) {
    rows.push(h('div', { key: 'volume', className: 'dstg-status-row' }, [
      h('div', { key: 'value', className: 'dstg-inline' }, [
        h('span', { key: 'pct', className: 'dstg-value' }, t('status.usage', { pct })),
        usage.mounted === false && typeof usage.mount === 'string'
          ? h('span', { key: 'mount', className: 'dstg-hint' }, t('status.unmounted', { mount: usage.mount }))
          : null,
      ]),
      h('div', {
        key: 'meter',
        className: 'dstg-meter',
        role: 'progressbar',
        'aria-label': t('status.usage', { pct }),
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': pct,
        'data-state': meterState,
      }, h('div', { className: 'dstg-meter-fill', style: { width: pct + '%' } })),
      h('div', { key: 'detail', className: 'dstg-hint' },
        t('status.used', { used: formatMb(usage.usedMb), total: formatMb(usage.totalMb) })),
    ]))
  }
  if (guardInfo !== null) {
    rows.push(h('div', { key: 'spill', className: 'dstg-status-row' }, [
      h('div', { key: 'value', className: 'dstg-hint' }, t('status.spill', {
        mb: formatMb(guardInfo.spillMb),
        count: numberOrZero(guardInfo.spillEntries),
      })),
    ]))
  }
  rows.push(h('div', { key: 'spill-ai', className: 'dstg-status-row' }, [
    h('div', { key: 'inline', className: 'dstg-inline' }, [
      h('button', {
        key: 'clean',
        type: 'button',
        className: 'dstg-btn',
        disabled: cleanDisabled,
        'aria-busy': cleanState.running === true ? 'true' : 'false',
        onClick: () => props.onCleanSpill(),
      }, cleanState.running === true ? t('spillAi.busy') : t('spillAi.label')),
      cleanText === ''
        ? null
        : h('div', {
          key: 'result',
          className: 'dstg-result',
          'data-kind': cleanError ? 'error' : 'ok',
          role: 'status',
          'aria-live': 'polite',
        }, cleanText),
    ]),
    h('div', { key: 'hint', className: 'dstg-hint' }, t('spillAi.hint')),
    data !== null && modelName !== ''
      ? h('div', { key: 'model', className: 'dstg-hint' }, t('spillAi.model', { model: modelName }))
      : data !== null && modelName === ''
        ? h('div', { key: 'model', className: 'dstg-hint' }, t('spillAi.noModel'))
        : null,
  ]))
  rows.push(h('div', { key: 'last-run', className: 'dstg-status-row' }, [
    h('div', { key: 'title', className: 'dstg-value' }, t('status.lastRunTitle')),
    h('div', { key: 'text', className: 'dstg-hint' }, describeLastRun(t, lastRun)),
  ]))
  if (data !== null && typeof data.at === 'string') {
    rows.push(h('div', { key: 'updated', className: 'dstg-hint' }, t('status.updated', { time: formatTime(data.at) })))
  }
  const runText = typeof runState.error === 'string' && runState.error !== ''
    ? t('run.error', { message: runState.error })
    : runState.result !== null && runState.result !== undefined
      ? t('run.done', { detail: describeRunDetail(t, runState.result) })
      : ''
  return h('div', { className: 'dstg-status' }, [
    h('div', { key: 'title', className: 'dstg-section-title' }, t('status.title')),
    ...notices,
    ...rows,
    h('div', { key: 'actions', className: 'dstg-status-row' }, [
      h('div', { key: 'inline', className: 'dstg-inline' }, [
        h('button', {
          key: 'run',
          type: 'button',
          className: 'dstg-btn',
          disabled: runState.running === true,
          'aria-busy': runState.running === true ? 'true' : 'false',
          onClick: () => props.onRun(),
        }, runState.running === true ? t('run.busy') : t('run.label')),
        runText === ''
          ? null
          : h('div', {
            key: 'result',
            className: 'dstg-result',
            'data-kind': typeof runState.error === 'string' && runState.error !== '' ? 'error' : 'ok',
            role: 'status',
            'aria-live': 'polite',
          }, runText),
      ]),
    ]),
  ])
}
/**
 * 内存盘区块：列出本插件创建/管理的 ram:// 卷；没有时给一个容量输入 + 创建按钮。
 * 数据来自 /dsh-tmp-memdisk/state 的 memdisks 字段，由 useGuardState 一起轮询。
 */
function MemdiskSection(props) {
  const t = props.t
  const data = asObject(props.state.data)
  const info = data === null ? null : asObject(data.memdisks)
  const createState = props.createState
  const limits = info === null ? null : asObject(info.limits)
  const minMb = limits === null ? 64 : numberOrZero(limits.minMb)
  const maxMb = limits === null ? 16 * 1024 : numberOrZero(limits.maxMb)
  const defaultMb = limits === null ? 2000 : numberOrZero(limits.defaultMb)
  const [sizeText, setSizeText] = React.useState(() => String(defaultMb))
  React.useEffect(() => {
    setSizeText(String(defaultMb))
  }, [defaultMb])
  const volumes = info !== null && Array.isArray(info.volumes) ? info.volumes : []
  const others = info === null ? 0 : numberOrZero(info.others)
  const unsupported = info !== null && info.supported === false
  const errorText = info !== null && typeof info.error === 'string' && info.error !== '' ? info.error : ''
  const rows = []
  if (props.state.status === 'loading' && info === null) {
    rows.push(h('div', { key: 'loading', className: 'dstg-hint' }, t('memdisk.loading')))
  }
  if (unsupported) {
    rows.push(h('div', { key: 'unsupported', className: 'dstg-hint', role: 'status' }, t('memdisk.unsupported')))
  } else if (errorText !== '') {
    rows.push(h('div', { key: 'error', className: 'dstg-hint', role: 'status' }, t('memdisk.error', { message: errorText })))
  } else if (volumes.length === 0) {
    rows.push(h('div', { key: 'empty', className: 'dstg-hint' }, t('memdisk.empty')))
  } else {
    for (const volume of volumes) {
      if (volume === null || typeof volume !== 'object') continue
      const mounted = volume.mounted === true
      const sizeMb = numberOrZero(volume.sizeMb)
      const pct = numberOrZero(volume.pct)
      const usedText = mounted
        ? t('memdisk.used', { used: formatMb(volume.usedMb), total: formatMb(volume.totalMb), pct })
        : t('memdisk.notMounted')
      const origin = volume.createdByPlugin === true ? t('memdisk.createdByPlugin') : t('memdisk.byDaemon')
      const activeMount = typeof info.activeMount === 'string' ? info.activeMount : ''
      const inUse = mounted && activeMount !== '' && volume.mountPoint === activeMount
      rows.push(h('div', { key: String(volume.imagePath ?? volume.device), className: 'dstg-memdisk-item' }, [
        h('div', { key: 'name', className: 'dstg-inline' }, [
          h('span', { key: 'label', className: 'dstg-value' }, String(volume.name || volume.mountPoint || volume.imagePath || '')),
          h('span', { key: 'origin', className: 'dstg-hint' }, origin),
          inUse ? h('span', { key: 'active', className: 'dstg-badge', 'data-kind': 'active' }, t('memdisk.badgeActive')) : null,
          volume.matchedByPrefix === true && volume.createdByPlugin !== true
            ? h('span', { key: 'prefix', className: 'dstg-badge', 'data-kind': 'prefix' }, t('memdisk.badgePrefix'))
            : null,
        ]),
        h('div', { key: 'detail', className: 'dstg-hint' }, `${t('memdisk.age', { sizeMb })} · ${usedText}`),
      ]))
    }
  }
  if (others > 0) {
    rows.push(h('div', { key: 'others', className: 'dstg-hint' }, t('memdisk.others', { count: others })))
  }
  const resultText = typeof createState.error === 'string' && createState.error !== ''
    ? t('memdisk.createError', { message: createState.error })
    : createState.result !== null && createState.result !== undefined && createState.result.ok === true
      ? t('memdisk.created', {
        name: String(createState.result.name ?? ''),
        sizeMb: numberOrZero(createState.result.sizeMb),
        mount: String(createState.result.mountPoint ?? ''),
      })
      : ''
  const numeric = Number(sizeText)
  const sizeValid = Number.isFinite(numeric) && Math.round(numeric) >= minMb && Math.round(numeric) <= maxMb
  // 空草稿不算「输错」：那是用户正在删字，别用红字催他。中间态（默认 2000
  // 删剩一个 5）同理，只在按钮上体现，输入框本身绝不被禁用——否则敲到一半
  // 就锁死，改不回去了。
  const sizeInvalid = String(sizeText).trim() !== '' && !sizeValid
  // 已经有一块 DSHTmp 前缀的盘（或状态还没读到）时不给创建入口，避免多建一块、
  // 让两份内存同时被占着。
  const showCreate = canCreateMemdisk(info)
  return h('div', { className: 'dstg-memdisk' }, [
    h('div', { key: 'title', className: 'dstg-section-title' }, t('memdisk.title')),
    h('div', { key: 'hint', className: 'dstg-hint' }, t('memdisk.hint')),
    info !== null && info.adopted === true && typeof info.activeMount === 'string'
      ? h('div', { key: 'adopted', className: 'dstg-result', role: 'status' }, t('memdisk.adopted', {
        name: String(info.activeMount).replace(/^.*\//, ''),
        mount: info.activeMount,
        configured: String(info.configuredMount ?? ''),
      }))
      : null,
    ...rows,
    h('div', { key: 'prefixHint', className: 'dstg-hint' }, t('memdisk.prefixHint')),
    showCreate
      ? h('div', { key: 'create', className: 'dstg-memdisk-create' }, [
        h('label', { key: 'label', className: 'dstg-hint', htmlFor: 'dstg-memdisk-size' }, t('memdisk.sizeMb')),
        h('input', {
          key: 'input',
          id: 'dstg-memdisk-size',
          className: sizeInvalid ? 'dstg-number dstg-number-invalid' : 'dstg-number',
          type: 'number',
          inputMode: 'numeric',
          min: minMb,
          max: maxMb,
          step: 1,
          value: sizeText,
          // 只有请求进行中才禁用输入框。容量是否合法只决定按钮能不能点，
          // 写在这里会让用户敲到一半（2000 → 5）就被锁死，打不出后面的数字。
          disabled: createState.running === true,
          'aria-invalid': sizeInvalid ? 'true' : 'false',
          'aria-describedby': 'dstg-memdisk-size-hint',
          onChange: (event) => setSizeText(event?.target?.value ?? ''),
        }),
        h('button', {
          key: 'button',
          type: 'button',
          className: 'dstg-btn',
          disabled: createState.running === true || !sizeValid || unsupported,
          'aria-busy': createState.running === true ? 'true' : 'false',
          onClick: () => props.onCreate(Math.round(numeric)),
        }, createState.running === true ? t('memdisk.creating') : t('memdisk.create')),
      ])
      : null,
    showCreate
      ? h('div', { key: 'sizeHint', id: 'dstg-memdisk-size-hint', className: 'dstg-hint' }, [
        t('memdisk.sizeHint', { min: minMb, max: maxMb, default: defaultMb }),
        sizeInvalid
          ? h('span', { key: 'invalid', className: 'dstg-invalid', role: 'alert' },
            t('memdisk.sizeInvalid', { min: minMb, max: maxMb }))
          : null,
      ])
      : null,
    resultText === ''
      ? null
      : h('div', {
        key: 'result',
        className: 'dstg-result',
        'data-kind': createState.error !== '' ? 'error' : 'ok',
        role: 'status',
        'aria-live': 'polite',
      }, resultText),
  ])
}
/** 完整卡片：配置 + 内存盘 + 状态 + 手动检查。 */
function ConfigCard(props) {
  const t = props.t
  const form = props.form
  const { snapshot, write } = useConfigSnapshot(form)
  const config = readConfigValue(snapshot)
  const editable = isEditable(snapshot)
  const guard = useGuardState()
  const data = asObject(guard.state.data)
  const models = data !== null && Array.isArray(data.models) ? data.models : []
  const selection = data === null ? null : asObject(data.defaultSelection)
  return h('div', { className: 'dstg-entry' }, [
    h('div', { key: 'heading', className: 'dstg-heading' }, [
      h('div', { key: 'title', className: 'dstg-section-title' }, t('settings.title')),
      isUnavailable(snapshot, form)
        ? h('div', { key: 'off', className: 'dstg-unavailable', role: 'status' }, t('settings.unavailable'))
        : null,
    ]),
    h(SwitchRow, {
      key: 'ai-cleanup',
      t,
      field: 'aiCleanup',
      titleKey: 'switch.aiCleanup.title',
      hintKey: 'switch.aiCleanup.hint',
      checked: config.aiCleanup,
      disabled: !editable,
      onChange: (next) => write('aiCleanup', next),
    }),
    h(ThresholdRow, {
      key: 'threshold',
      t,
      value: config.aiCleanupThresholdPct,
      disabled: !editable || !config.aiCleanup,
      onChange: (next) => write('aiCleanupThresholdPct', next),
    }),
    h(ModelRow, {
      key: 'model',
      t,
      models,
      value: config.aiCleanupModel,
      followLabel: followText(t, selection),
      disabled: !editable,
      onChange: (next) => write('aiCleanupModel', next),
    }),
    h(SwitchRow, {
      key: 'notify',
      t,
      field: 'notifyOnCleanup',
      titleKey: 'switch.notify.title',
      hintKey: 'switch.notify.hint',
      checked: config.notifyOnCleanup,
      disabled: !editable,
      onChange: (next) => write('notifyOnCleanup', next),
    }),
    h(SwitchRow, {
      key: 'surge',
      t,
      field: 'injectOnSurge',
      titleKey: 'switch.surge.title',
      hintKey: 'switch.surge.hint',
      checked: config.injectOnSurge,
      disabled: !editable,
      onChange: (next) => write('injectOnSurge', next),
    }),
    h(SwitchRow, {
      key: 'sidebar',
      t,
      field: 'sidebarUsage',
      titleKey: 'switch.sidebar.title',
      hintKey: 'switch.sidebar.hint',
      checked: config.sidebarUsage,
      disabled: !editable,
      onChange: (next) => write('sidebarUsage', next),
    }),
    h(MemdiskSection, {
      key: 'memdisk',
      t,
      state: guard.state,
      createState: guard.creating,
      onCreate: guard.createMemdisk,
    }),
    h(StatusSection, {
      key: 'status',
      t,
      state: guard.state,
      runState: guard.run,
      cleanState: guard.cleanSpill,
      threshold: config.aiCleanupThresholdPct,
      onRun: guard.runNow,
      onCleanSpill: guard.cleanSpillNow,
    }),
  ])
}
