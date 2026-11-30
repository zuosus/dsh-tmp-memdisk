// ---- 小工具 ----
/** 本插件创建/管理的卷名前缀，也是"重启后能找回已有盘"的约定。 */
const NAME_PREFIX = 'DSHTmp'
/**
 * 是否显示"创建内存盘"入口。
 *
 * 只要清点里出现一块名字带 DSHTmp 前缀的卷（或 host 用 matchedByPrefix 标出来），
 * 就说明已经有一块本插件的盘，再建只会多占一份内存 —— 此时不显示创建。
 * 状态还没读到（info 为空 / 非对象）时也一律不显示：宁可先空着，也不能在
 * “尚不知道有没有盘”的时候给出创建入口，让用户误建第二块。
 *
 * @param {object|null} info /dsh-tmp-memdisk/state 的 memdisks 字段
 * @returns {boolean}
 */
function canCreateMemdisk(info) {
  const data = asObject(info)
  // 还没有一份真正的清点结果（volumes 字段都不在）时按"尚不知道"处理，先不显示。
  if (data === null || !Array.isArray(data.volumes)) return false
  const prefix = typeof data.namePrefix === 'string' && data.namePrefix !== ''
    ? data.namePrefix
    : NAME_PREFIX
  const volumes = data.volumes
  const lower = prefix.toLowerCase()
  for (const volume of volumes) {
    const entry = asObject(volume)
    if (entry === null) continue
    if (entry.matchedByPrefix === true) return false
    const name = typeof entry.name === 'string' ? entry.name : ''
    if (name !== '' && name.toLowerCase().startsWith(lower)) return false
  }
  return true
}
/** 把 locale bind 函数包成带 {name} 插值的 t。 */
function makeT(bind) {
  return function t(key, params) {
    const raw = bind(key)
    // 字典没注册成功时（命名空间被占用）退回本文件自带的字典，别让界面只剩键名
  const text = typeof raw === 'string' && raw !== key ? raw : (ZH[key] ?? EN[key] ?? key)
    if (params === undefined) return text
    return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  }
}
/** 注入样式表；同一 id 已存在且内容一致时不动。 */
function ensureStyles(id, css) {
  if (typeof document === 'undefined') return
  const existing = document.getElementById(id)
  if (existing !== null && existing.textContent === css) return
  if (existing !== null) existing.remove()
  const element = document.createElement('style')
  element.id = id
  element.textContent = css
  document.head.appendChild(element)
}
/** 非 null 的对象才当对象用。 */
function asObject(value) {
  return value !== null && value !== undefined && typeof value === 'object' ? value : null
}
/** volatile 字段在快照里可能带着 { get() } 包装；两种形状都接受。 */
function unwrap(raw) {
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
    try {
      return raw.get()
    } catch {
      return undefined
    }
  }
  return raw
}
/**
 * 读一份表单快照。
 *
 * 行配置页拿到的 props.form 是插件管理器转交的 { state, mutate }，
 * configForms.get() 返回的控制器则是 { getSnapshot, subscribe, set, mutate }。
 * 两种形状都在这里归一化。
 */
function readSnapshot(form) {
  if (form === undefined || form === null) return { status: 'unavailable', value: undefined, writable: false }
  try {
    if (typeof form.getSnapshot === 'function') {
      const snapshot = form.getSnapshot()
      if (snapshot !== null && typeof snapshot === 'object') return snapshot
    }
    if (form.state !== null && typeof form.state === 'object') return form.state
  } catch {
    /* 表单句柄异常时按不可编辑处理 */
  }
  return { status: 'unavailable', value: undefined, writable: false }
}
/** 两份快照等价时不写新对象，避免 effect 触发循环渲染。 */
function sameSnapshot(previous, next) {
  if (previous === next) return true
  if (previous === undefined || previous === null || next === undefined || next === null) return false
  return previous.status === next.status && previous.revision === next.revision
    && previous.value === next.value && previous.writable === next.writable
}
/**
 * 写一个配置字段。
 *
 * 优先 form.set；插件管理器转交的 form 只有 mutate，于是退回
 * `mutate([{ op: 'set', path: [field], value }])`。不显式传 revision：
 * 控制器的 mutate 自己取最新版本，连续两次写入不会因为旧 revision 被拒。
 *
 * 返回 Host 是否受理：true 受理、false 拒绝或跳过，传输失败也归为 false，
 * 不把 rejection 抛给调用方。本地回显靠这个结果决定保留还是撤销覆盖。
 */
function writeField(form, field, value) {
  if (form === undefined || form === null) return Promise.resolve(false)
  try {
    if (typeof form.set === 'function') return settleWrite(form.set(field, value))
    if (typeof form.mutate === 'function') {
      return settleWrite(form.mutate([{ op: 'set', path: [field], value }]))
    }
  } catch {
    return Promise.resolve(false)
  }
  return Promise.resolve(false)
}
/** 把一次写入的返回值归一成 Promise<boolean>：只有明确的 false / reject 算失败。 */
function settleWrite(result) {
  if (result !== null && result !== undefined && typeof result.then === 'function') {
    return Promise.resolve(result).then((accepted) => accepted !== false, () => false)
  }
  return Promise.resolve(result !== false)
}

/**
 * 本地回显（乐观更新）。
 *
 * 行配置页拿到的 form 是 `{ state, mutate }`：state 是 Host 快照，mutate 是唯一
 * 写入口，但**没有 subscribe**——写入成功后页面拿不到新快照，控件会先弹回旧值，
 * 要等管理器因为别的原因重绘才恢复。这里用一层本地覆盖把"刚写进去的值"记下来，
 * 读取时叠在快照的 value 之上；Host 的 revision 一变（说明已确认这一轮写入），
 * 覆盖就失效，以 Host 为准。
 *
 * 覆盖表形状：`{ [field]: { value, revision } }`，revision 是写入时读到的版本。
 */
function emptyLocal() {
  return {}
}
/** 快照的版本号；快照缺失时记 undefined，与同样缺版本的写入配对。 */
function snapshotRevision(snapshot) {
  const object = asObject(snapshot)
  return object === null ? undefined : object.revision
}
/** 记一次本地写入，返回新的覆盖表（不改传入的表）。 */
function applyLocalWrite(local, field, value, revision) {
  const next = { ...(asObject(local) ?? {}) }
  next[field] = { value, revision }
  return next
}
/** 撤掉一个字段的覆盖；没有这个字段时原样返回，避免多余渲染。 */
function dropLocalField(local, field) {
  const current = asObject(local) ?? {}
  if (!(field in current)) return current
  const next = { ...current }
  delete next[field]
  return next
}
/** 只留下仍属于当前 Host 版本的覆盖；revision 变了说明 Host 已经确认。 */
function pruneLocal(local, revision) {
  const current = asObject(local) ?? {}
  let changed = false
  const next = {}
  for (const field of Object.keys(current)) {
    const entry = asObject(current[field])
    if (entry !== null && entry.revision === revision) next[field] = entry
    else changed = true
  }
  return changed ? next : current
}
/**
 * 把本地覆盖叠到快照上，返回用于渲染的副本。
 *
 * 不可用 / 只读时不叠：写不进去的时候不能假装成功。没有可用的覆盖、
 * 或 Host 版本已经前进时，原样返回同一份快照（引用不变）。
 */
function mergeLocal(snapshot, local) {
  const base = asObject(snapshot)
  const overlay = asObject(local)
  if (base === null || overlay === null) return snapshot
  if (base.status === 'unavailable' || base.writable === false) return snapshot
  const revision = base.revision
  let value = null
  for (const field of Object.keys(overlay)) {
    const entry = asObject(overlay[field])
    if (entry === null || entry.revision !== revision) continue
    if (value === null) value = { ...(asObject(base.value) ?? {}) }
    value[field] = entry.value
  }
  if (value === null) return snapshot
  return { ...base, value }
}
/** 只有 `{ state, mutate }` 这种没有推送通道的形状才需要本地回显。 */
function needsLocalEcho(form) {
  if (form === undefined || form === null) return false
  if (typeof form.getSnapshot === 'function') return false
  if (typeof form.subscribe === 'function') return false
  return typeof form.set === 'function' || typeof form.mutate === 'function'
}
/** 把阈值夹到 50–99 并取整；非数字回落到默认值。 */
function clampThreshold(raw) {
  const number = Number(raw)
  if (!Number.isFinite(number)) return THRESHOLD_DEFAULT
  const rounded = Math.round(number)
  if (rounded < THRESHOLD_MIN) return THRESHOLD_MIN
  if (rounded > THRESHOLD_MAX) return THRESHOLD_MAX
  return rounded
}
/**
 * 从快照的 value 里取本页关心的字段，缺失时用 schema 默认值。
 *
 * 这是一份**手写白名单**：每加一个可编辑字段，都要在这里补一行（LESSONS
 * 2026-12-01 记过一次漏扩展投影，结果「写进去了但界面弹回」，被当成保存失败）。
 * 漏掉时读到的是 undefined，受控控件会画成"关/空"。
 */
function readConfigValue(snapshot) {
  const source = asObject(snapshot) === null ? {} : asObject(snapshot.value) ?? {}
  const aiCleanup = unwrap(source.aiCleanup)
  const model = unwrap(source.aiCleanupModel)
  const notify = unwrap(source.notifyOnCleanup)
  const surge = unwrap(source.injectOnSurge)
  const sidebarUsage = unwrap(source.sidebarUsage)
  return {
    aiCleanup: aiCleanup === true,
    aiCleanupThresholdPct: clampThreshold(unwrap(source.aiCleanupThresholdPct)),
    aiCleanupModel: typeof model === 'string' ? model : '',
    notifyOnCleanup: notify !== false,
    injectOnSurge: surge === true,
    // 默认打开：只有明确写成 false 才算关（与 schema 默认值一致）。
    sidebarUsage: sidebarUsage !== false,
  }
}
/** 只有 Host 明确就绪且可写时才允许操作控件。 */
function isEditable(snapshot) {
  return asObject(snapshot) !== null && snapshot.status === 'ready' && snapshot.writable !== false
}
/** 需要显示"不可编辑"提示的情形：没有表单、命名空间不可用、或明确只读。 */
function isUnavailable(snapshot, form) {
  if (form === undefined || form === null) return true
  if (asObject(snapshot) === null) return true
  if (snapshot.status === 'unavailable') return true
  return snapshot.status === 'ready' && snapshot.writable === false
}
/**
 * 取 provider/model。模型 id 自己可能带斜杠，所以只在第一个斜杠处切。
 * @param {string} text
 * @returns {{ provider: string, model: string } | null}
 */
function parseChoice(text) {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  if (raw === '') return null
  const cut = raw.indexOf('/')
  if (cut <= 0 || cut === raw.length - 1) return null
  return { provider: raw.slice(0, cut), model: raw.slice(cut + 1) }
}
/** 模型目录里是否已经有这个 provider/model。 */
function catalogHasModel(models, value) {
  const choice = parseChoice(value)
  if (choice === null) return false
  for (const entry of Array.isArray(models) ? models : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (entry.provider === choice.provider && entry.model === choice.model) return true
  }
  return false
}
/** 把扁平模型目录按 provider 分组，供 <optgroup> 使用。 */
function groupModels(models) {
  const groups = []
  const index = new Map()
  for (const entry of Array.isArray(models) ? models : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.provider !== 'string' || entry.provider === '') continue
    if (typeof entry.model !== 'string' || entry.model === '') continue
    let group = index.get(entry.provider)
    if (group === undefined) {
      const providerName = typeof entry.providerName === 'string' && entry.providerName !== ''
        ? entry.providerName
        : entry.provider
      group = { provider: entry.provider, label: providerName, items: [] }
      index.set(entry.provider, group)
      groups.push(group)
    }
    const value = entry.provider + '/' + entry.model
    if (group.items.some((item) => item.value === value)) continue
    group.items.push({
      value,
      label: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.model,
    })
  }
  return groups
}
/** "跟随当前选择"，已知当前选择时把 provider/model 附在后面。 */
function followText(t, selection) {
  if (selection !== null && typeof selection === 'object'
    && typeof selection.provider === 'string' && selection.provider !== ''
    && typeof selection.model === 'string' && selection.model !== '') {
    return t('model.followKnown', { model: selection.provider + '/' + selection.model })
  }
  return t('model.follow')
}
/** 体积显示：1024 MB 以上换成 GB，避免状态区出现五位数字。 */
function formatMb(mb) {
  const number = Number(mb)
  if (!Number.isFinite(number) || number <= 0) return '0 MB'
  return number >= 1024 ? (number / 1024).toFixed(1) + ' GB' : Math.round(number) + ' MB'
}
/** 转整数，非数字按 0。 */
function numberOrZero(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : 0
}
/** ISO 时间转本地时间；解析不了就原样显示。 */
function formatTime(iso) {
  if (typeof iso !== 'string' || iso === '') return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return date.toLocaleString()
  } catch {
    return iso
  }
}
function messageOf(error) {
  if (error === undefined || error === null) return ''
  if (typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}
/** 把 Host 的原因码翻成人话；未知原因码原样显示。 */
function reasonText(t, reason) {
  if (typeof reason !== 'string' || reason === '') return ''
  if (reason.indexOf('ai-failed') === 0) return t('reason.aiFailed')
  const key = {
    'below-threshold': 'reason.belowThreshold',
    'threshold-ai': 'reason.thresholdAi',
    'threshold-spill': 'reason.thresholdSpill',
    'mount-missing': 'reason.mountMissing',
    'mount-unavailable': 'reason.mountMissing',
    'ai-no-model': 'reason.aiNoModel',
    failed: 'reason.failed',
  }[reason]
  return key === undefined ? reason : t(key)
}
function actionText(t, action) {
  if (action === 'ai') return t('action.ai')
  if (action === 'spill') return t('action.spill')
  return t('action.none')
}
/** 最近一次清理结果的一行说明。 */
function describeLastRun(t, lastRun) {
  const run = asObject(lastRun)
  if (run === null) return t('status.lastRunNone')
  const parts = [formatTime(run.at), actionText(t, run.action)]
  if (Number.isFinite(Number(run.pct))) parts.push(t('status.pct', { pct: Math.round(Number(run.pct)) }))
  if (numberOrZero(run.deleted) > 0) parts.push(t('status.deleted', { count: numberOrZero(run.deleted) }))
  if (Number(run.freedMb) > 0) parts.push(t('status.freed', { mb: formatMb(run.freedMb) }))
  const text = parts.join(' · ')
  if (typeof run.error === 'string' && run.error !== '') return text + ' · ' + t('status.failed', { message: run.error })
  if (run.action === 'none') {
    const reason = reasonText(t, run.reason)
    if (reason !== '') return text + ' · ' + reason
  }
  return text
}
/** POST /run 的结果说明（不含"检查完成："前缀）。 */
function describeRunDetail(t, result) {
  const parts = []
  if (Number.isFinite(Number(result.pct))) parts.push(t('run.pct', { pct: Math.round(Number(result.pct)) }))
  if (result.action === 'ai') {
    parts.push(t('run.ai', { count: numberOrZero(result.deleted), mb: formatMb(result.freedMb) }))
  } else if (result.action === 'spill') {
    parts.push(t('run.spill', { mb: formatMb(result.freedMb) }))
  } else {
    parts.push(t('run.none', { reason: reasonText(t, result.reason) }))
  }
  return parts.join(' · ')
}
/** 截断一段可能很长的模型理由，避免把状态行撑成多行。 */
function truncateText(text, max) {
  const raw = String(text)
  if (raw.length <= max) return raw
  return raw.slice(0, Math.max(0, max - 1)) + '…'
}

/** 手动 AI 清理落盘文件的结果说明。 */
function describeSpillClean(t, result) {
  const run = asObject(result)
  if (run === null) return ''
  if (run.reason === 'spill-empty') return t('spillAi.empty')
  const parts = [t('spillAi.done', {
    count: numberOrZero(run.deleted),
    mb: formatMb(run.freedMb),
  })]
  if (typeof run.rationale === 'string' && run.rationale.trim() !== '') {
    parts.push(t('spillAi.rationale', { text: truncateText(run.rationale.trim(), 140) }))
  }
  return parts.join(' · ')
}

/** 把清理失败的原因码翻成人话；未知原因原样显示。 */
function describeSpillError(t, error) {
  const message = typeof error === 'string' ? error : messageOf(error)
  if (message === 'no-model' || message === 'ai-failed:no-model' || message === 'no-llm' || message === 'ai-failed:no-llm') {
    return t('spillAi.noModel')
  }
  return message
}

/** 同源 JSON 请求；接口没起来或返回非 2xx 时抛错，由调用方显示成一行文字。 */
async function readJson(path, init) {
  if (typeof fetch !== 'function') throw new Error('fetch is unavailable')
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', ...init })
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (response.ok !== true) {
    const detail = payload !== null && typeof payload.error === 'string' && payload.error !== ''
      ? payload.error
      : 'HTTP ' + response.status
    throw new Error(detail)
  }
  return payload
}
