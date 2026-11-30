/**
 * 常量与双语字典。
 *
 * 这一份是 client.js 的源码片段之一：构建时按 scripts/build-client.mjs 的顺序
 * 拼接进同一个作用域，所以这里只有声明、没有 import/export。
 */

/**
 * React 与 createElement 的共享句柄。
 *
 * 浏览器半由 Host 以 lazy-CJS 工厂下发，`require` 只在工厂内部可用；而组件与
 * 工具函数都在工厂外层声明（拼接后同处一个作用域），所以句柄由 main.js 的
 * 工厂在激活时填入。组件只会在激活之后被渲染，读到的永远是已填好的值。
 */
let React = null
/** `React.createElement` 的别名，拼接后所有片段共用。 */
let h = null

/** profile patch 里的行 id；configForms 以它作为命名空间。 */
const PLUGIN_ID = 'dsh-tmp-memdisk'
/** 包名；bundle 配置页的 key 与模块 id 都用它。 */
const PACKAGE_NAME = 'dsh-tmp-memdisk'
const ROW_SLOT = 'plugins.row.config'
const BUNDLE_SLOT = 'plugins.bundle.config'
/** 行配置页的 key：`<包名>#<行 id>`。 */
const ROW_KEY = 'dsh-tmp-memdisk#dsh-tmp-memdisk'
const ROUTE_STATE = '/dsh-tmp-memdisk/state'
/** 侧栏那一行用的轻量用量快照（只 statfs，2 秒轮询扛得住）。 */
const ROUTE_USAGE = '/dsh-tmp-memdisk/usage'
const ROUTE_RUN = '/dsh-tmp-memdisk/run'
const ROUTE_MEMDISK_CREATE = '/dsh-tmp-memdisk/memdisk/create'
const ROUTE_CLEAN_SPILL_AI = '/dsh-tmp-memdisk/spill/ai-clean'
/** 本插件拥有的 locale 命名空间。 */
const NS = 'tmpguard'
const STYLE_ID = 'dsh-tmp-memdisk-styles'
/** 阈值可接受范围，与 src/host/config.js 的 schema 一致。 */
const THRESHOLD_MIN = 50
const THRESHOLD_MAX = 99
const THRESHOLD_DEFAULT = 90
/** 状态区轮询间隔：15 秒，且只在页面可见时轮询。 */
const POLL_MS = 15000

// ---- 字典：locale 服务用扁平点号键，嵌套对象会被当成多个 locale id ----
const EN = {
  summary: 'AI cleanup, threshold, model and notifications',
  'settings.title': 'Temp disk guard',
  'settings.unavailable': 'This configuration is not editable in the current version.',
  'switch.aiCleanup.title': 'AI cleanup',
  'switch.aiCleanup.hint': 'Off: crossing the threshold spills the whole RAM disk to disk (nothing is deleted). On: crossing the threshold hands the inventory to the selected model for analysis and cleanup.',
  'threshold.title': 'Trigger threshold',
  'threshold.hint': 'Cleanup triggers once RAM disk usage reaches this percentage. Adjustable only while AI cleanup is on; the value is kept while it is off.',
  'threshold.slider': 'Trigger threshold slider',
  'model.title': 'Cleanup model',
  'model.hint': 'The model that analyses and performs the cleanup. By default it follows the model currently selected in DSH.',
  'model.follow': 'Follow current selection',
  'model.followKnown': 'Follow current selection ({model})',
  'model.hintEmpty': 'The model catalog has not loaded yet, so only "follow current selection" is available.',
  'model.unknown': '{model} (configured, not in the registered list)',
  'switch.notify.title': 'Notify after cleanup',
  'switch.notify.hint': 'Send one system notification after each cleanup or spill.',
  'switch.surge.title': 'Warn about sudden growth',
  'switch.surge.hint': 'When RAM disk usage jumps by a large amount in one check, ask the active assistant to clean up test and build leftovers after finishing the current task. Off by default.',
  'status.title': 'Runtime status',
  'status.loading': 'Reading runtime status…',
  'status.stale': 'Status refresh failed: {message} (showing the last known values)',
  'status.unavailable': 'Status endpoint unavailable: {message}',
  'status.usage': 'RAM disk used: {pct}%',
  'status.unmounted': '{mount} is not mounted',
  'status.used': 'Used {used} of {total}',
  'status.spill': 'Spill directory: {mb} · {count} entries',
  'status.lastRunTitle': 'Last cleanup',
  'status.lastRunNone': 'No cleanup has run yet',
  'status.deleted': '{count} entries deleted',
  'status.freed': 'freed {mb}',
  'status.pct': 'level {pct}%',
  'status.failed': 'failed: {message}',
  'status.updated': 'Status updated at {time}',
  'run.label': 'Check now',
  'run.busy': 'Checking…',
  'run.done': 'Check finished: {detail}',
  'run.error': 'Check failed: {message}',
  'run.pct': 'level {pct}%',
  'run.ai': 'AI cleanup deleted {count} entries and freed {mb}',
  'run.spill': 'spilled the whole volume and freed {mb}',
  'run.none': 'nothing was cleaned ({reason})',
  'spillAi.label': 'Clean up spilled files with AI',
  'spillAi.busy': 'Investigating…',
  'spillAi.hint': 'Sends the temp folders already spilled to disk to the cleanup model, then deletes only what it says is safe. Deletion is permanent.',
  'spillAi.model': 'Cleanup model: {model}',
  'spillAi.noModel': 'No cleanup model is available. Choose one above or select a model in DSH.',
  'spillAi.done': 'AI cleanup deleted {count} entries and freed {mb}',
  'spillAi.rationale': 'model: {text}',
  'spillAi.empty': 'No spilled entries to clean up',
  'spillAi.error': 'Spill cleanup failed: {message}',
  'action.ai': 'AI cleanup',
  'action.spill': 'spilled to disk',
  'action.none': 'not triggered',
  'reason.belowThreshold': 'below threshold',
  'reason.thresholdAi': 'threshold reached, handed to AI',
  'reason.thresholdSpill': 'threshold reached, spilled to disk',
  'reason.mountMissing': 'RAM disk not mounted',
  'reason.aiNoModel': 'no usable model, spilled to disk instead',
  'reason.aiFailed': 'model call failed, spilled to disk instead',
  'reason.failed': 'execution failed',
  'memdisk.title': 'Managed RAM disks',
  'memdisk.hint': 'RAM disks this plugin created or supervises (macOS: hdiutil RAM disk; Linux: tmpfs mount; Windows: ImDisk virtual disk).',
  'memdisk.loading': 'Reading RAM disks…',
  'memdisk.empty': 'No managed RAM disks yet. Create one below to redirect DSH temp writes.',
  'memdisk.others': '{count} other RAM disk(s) on this machine are not managed by this plugin.',
  'memdisk.unsupported': 'RAM disk management is unavailable: the platform or the required tool (hdiutil / mount / ImDisk) is not installed.',
  'memdisk.error': 'Could not read RAM disks: {message}',
  'memdisk.sizeMb': 'Size (MB)',
  'memdisk.sizeHint': 'Between {min} and {max} MB. Default {default}.',
  'memdisk.sizeInvalid': 'Enter a whole number between {min} and {max} MB.',
  'memdisk.create': 'Create RAM disk',
  'memdisk.creating': 'Creating…',
  'memdisk.created': 'Created {name} ({sizeMb} MB) at {mount}',
  'memdisk.createError': 'Creation failed: {message}',
  'memdisk.notMounted': 'not mounted',
  'memdisk.used': 'Used {used} / {total} ({pct}%)',
  'memdisk.createdByPlugin': 'created by plugin',
  'memdisk.byDaemon': 'created by daemon',
  'memdisk.age': 'size {sizeMb} MB',
  'memdisk.usageUnavailable': 'usage unavailable',
  'memdisk.prefixHint': 'Names always start with DSHTmp, so the plugin finds an existing disk again after a restart instead of creating another.',
  'memdisk.badgePrefix': 'found by name',
  'memdisk.badgeActive': 'in use',
  'memdisk.adopted': 'Reconnected to {name} at {mount} (configured {configured} was not mounted).',
  'memdisk.nameRule': 'Name must start with DSHTmp.',
  'switch.sidebar.title': 'Usage line in the sidebar',
  'switch.sidebar.hint': 'Adds one line at the bottom of the left sidebar, just above More: the RAM disk name and how full it is, refreshed every couple of seconds. Turn it off to remove the line; the row is also the way back to this settings page.',
  'sidebar.panel.label': 'RAM disk usage',
  'sidebar.panel.fallback': 'RAM disk',
  'sidebar.usage.used': '{name} used {pct}%',
  'sidebar.usage.pctOnly': '{pct}%',
  'sidebar.usage.unmounted': '{name} not mounted',
  'sidebar.usage.unknown': '{name} usage unknown',
  'sidebar.usage.loading': 'Reading RAM disk usage…',
}
const ZH = {
  summary: 'AI 清理、阈值、模型与通知设置',
  'settings.title': '临时目录守卫',
  'settings.unavailable': '此配置在当前版本不可编辑',
  'switch.aiCleanup.title': 'AI 清理',
  'switch.aiCleanup.hint': '关闭时越过阈值就把整盘内容保存到硬盘（数据只是搬到磁盘，不丢）；打开时越过阈值交给所选模型分析并清理。',
  'threshold.title': '触发阈值',
  'threshold.hint': '内存盘已用百分比达到该值时触发清理。仅在 AI 清理打开时可调；关闭期间保留当前值。',
  'threshold.slider': '触发阈值滑块',
  'model.title': '清理模型',
  'model.hint': '分析与执行清理所用的模型。默认跟随你在 DSH 里当前选择的模型。',
  'model.follow': '跟随当前选择',
  'model.followKnown': '跟随当前选择（{model}）',
  'model.hintEmpty': '模型目录尚未读取到，暂时只能跟随当前选择。',
  'model.unknown': '{model}（当前配置，不在已注册列表里）',
  'switch.notify.title': '清理后通知',
  'switch.notify.hint': '每次清理或保存到硬盘后发一条系统通知。',
  'switch.surge.title': '容量突增提醒',
  'switch.surge.hint': '内存盘用量在短时间内大增时，提醒当前会话在完成手头任务后清理测试与构建产物。默认关闭；不会打断当前工作。',
  'status.title': '运行状态',
  'status.loading': '正在读取运行状态…',
  'status.stale': '状态刷新失败：{message}（显示的是上次的数据）',
  'status.unavailable': '状态接口不可用：{message}',
  'status.usage': '内存盘已用 {pct}%',
  'status.unmounted': '{mount} 未挂载',
  'status.used': '已用 {used} / 共 {total}',
  'status.spill': '溢出目录 {mb} · {count} 条',
  'status.lastRunTitle': '最近一次清理',
  'status.lastRunNone': '还没有清理记录',
  'status.deleted': '删除 {count} 项',
  'status.freed': '腾出 {mb}',
  'status.pct': '水位 {pct}%',
  'status.failed': '失败：{message}',
  'status.updated': '状态更新于 {time}',
  'run.label': '立即检查一次',
  'run.busy': '正在检查…',
  'run.done': '检查完成：{detail}',
  'run.error': '检查失败：{message}',
  'run.pct': '水位 {pct}%',
  'run.ai': 'AI 清理删除 {count} 项，腾出 {mb}',
  'run.spill': '整盘保存到硬盘腾出 {mb}',
  'run.none': '未触发清理（{reason}）',
  'spillAi.label': '用模型清理已保存到硬盘文件',
  'spillAi.busy': '正在调查…',
  'spillAi.hint': '把已经保存到硬盘的临时文件夹清单交给清理模型调查，只删除它认为可安全删除的条目。删除不可恢复。',
  'spillAi.model': '清理模型：{model}',
  'spillAi.noModel': '没有可用的清理模型：请在上方选择，或先在 DSH 里选一个模型。',
  'spillAi.done': 'AI 清理删除 {count} 项，腾出 {mb}',
  'spillAi.rationale': '模型理由：{text}',
  'spillAi.empty': '没有可清理的已保存到硬盘条目',
  'spillAi.error': '保存到硬盘的清理失败：{message}',
  'action.ai': 'AI 清理',
  'action.spill': '整盘保存到硬盘',
  'action.none': '未触发',
  'reason.belowThreshold': '未达阈值',
  'reason.thresholdAi': '达到阈值，交给 AI 清理',
  'reason.thresholdSpill': '达到阈值，整盘保存到硬盘',
  'reason.mountMissing': '内存盘未挂载',
  'reason.aiNoModel': '没有可用模型，已改为保存到硬盘',
  'reason.aiFailed': 'AI 调用失败，已改为保存到硬盘',
  'reason.failed': '执行失败',
  'memdisk.title': '本插件管理的内存盘',
  'memdisk.hint': '本插件创建或监管的内存盘（macOS：hdiutil 内存盘；Linux：tmpfs 挂载；Windows：ImDisk 虚拟盘）。',
  'memdisk.loading': '正在读取内存盘…',
  'memdisk.empty': '还没有受管理的内存盘。在下方指定容量创建一块，DSH 的临时写入就会落到内存盘。',
  'memdisk.others': '这台机器上另有 {count} 块内存盘，不由本插件管理。',
  'memdisk.unsupported': '内存盘管理不可用：当前平台或所需工具（hdiutil / mount / ImDisk）缺失。',
  'memdisk.error': '读取内存盘失败：{message}',
  'memdisk.sizeMb': '容量（MB）',
  'memdisk.sizeHint': '范围 {min}–{max} MB，默认 {default}。',
  'memdisk.sizeInvalid': '请填 {min}–{max} 之间的整数（单位 MB）。',
  'memdisk.create': '创建内存盘',
  'memdisk.creating': '正在创建…',
  'memdisk.created': '已创建 {name}（{sizeMb} MB），挂载于 {mount}',
  'memdisk.createError': '创建失败：{message}',
  'memdisk.notMounted': '未挂载',
  'memdisk.used': '已用 {used} / 共 {total}（{pct}%）',
  'memdisk.createdByPlugin': '插件创建',
  'memdisk.byDaemon': '守护创建',
  'memdisk.age': '容量 {sizeMb} MB',
  'memdisk.usageUnavailable': '用量不可用',
  'memdisk.prefixHint': '卷名一律以 DSHTmp 开头，DSH 重启后插件靠这个名字找回已有的盘，而不是再建一块。',
  'memdisk.badgePrefix': '按名字找回',
  'memdisk.badgeActive': '正在使用',
  'memdisk.adopted': '已接回 {name}（{mount}）：配置的 {configured} 当时未挂载。',
  'memdisk.nameRule': '卷名必须以 DSHTmp 开头。',
  'switch.sidebar.title': '侧栏用量行',
  'switch.sidebar.hint': '在左侧栏最下方、More 上方加一行：显示内存盘名字与已占用百分比，每两秒刷新一次。关掉即移除这一行；这一行同时也是回到本设置页的入口。',
  'sidebar.panel.label': '内存盘用量',
  'sidebar.panel.fallback': '内存盘',
  'sidebar.usage.used': '{name} 已占用 {pct}%',
  'sidebar.usage.pctOnly': '{pct}%',
  'sidebar.usage.unmounted': '{name} 未挂载',
  'sidebar.usage.unknown': '{name} 占用未知',
  'sidebar.usage.loading': '正在读取内存盘用量…',
}
const DICT = { en: EN, zh: ZH }
