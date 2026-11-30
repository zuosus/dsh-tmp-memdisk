/**
 * tmpguard 的共享契约：标识、路由、默认值、阈值边界与状态形状。
 *
 * 这里只有纯数据与类型注释，不做任何 IO，也不 import 任何东西，因此 Host
 * 半与测试都能安全引用。客户端半是同目录构建出的单文件，契约值由它自己
 * 复制一份（见 client.js 顶部常量），改动时两边要一起改。
 */

/** 插件在 profile patch 里的行 id；configForms 用它定位这一行的 Config 文档。 */
export const PLUGIN_ID = 'dsh-tmp-memdisk'

/** 包名；`plugins.bundle.config` 与插件行配置页的键都基于它。 */
export const PACKAGE_NAME = 'dsh-tmp-memdisk'

/** 插件自有数据目录名（位于 $DSH_HOME/plugins/ 之下）。 */
export const DATA_DIR_NAME = 'dsh-tmp-memdisk'

/** 只读状态快照。 */
export const ROUTE_STATE = '/dsh-tmp-memdisk/state'

/**
 * 侧栏那一行用的轻量用量快照（只 statfs，不起子进程）。
 *
 * 与 ROUTE_STATE 分开的原因：状态接口要清点所有内存盘、量溢出目录、列模型
 * 目录，一次几百毫秒到几秒；侧栏那一行是常驻的、前后台都会轮询，扛不住那个
 * 成本，也不该因为模型目录读失败而整行消失。
 */
export const ROUTE_USAGE = '/dsh-tmp-memdisk/usage'

/** 立即跑一轮评估（AI 或落盘），返回本轮结果。 */
export const ROUTE_RUN = '/dsh-tmp-memdisk/run'

/** 清空磁盘溢出目录。 */
export const ROUTE_CLEAR_SPILL = '/dsh-tmp-memdisk/spill/clear'

/** 手动把磁盘溢出目录里已落盘的临时条目交给模型调查并清理。 */
export const ROUTE_CLEAN_SPILL_AI = '/dsh-tmp-memdisk/spill/ai-clean'

/** 按用户指定的容量创建一块本插件管理的 memdisk。 */
export const ROUTE_MEMDISK_CREATE = '/dsh-tmp-memdisk/memdisk/create'

/** 一次水位评估可能采取的清理方式。 */
export const ACTION = {
  /** 交给所选模型分析并执行删除。 */
  ai: 'ai',
  /** 不调用模型，整盘溢写到磁盘。 */
  spill: 'spill',
  /** 手动把已落盘条目交给模型调查并清理。 */
  spillAi: 'spill-ai',
  /** 未越过阈值或未启用：什么都不做。 */
  none: 'none',
}

/** 可被配置覆盖的默认值；与 config.js 的 schema 默认值保持一致。 */
export const DEFAULTS = {
  mount: '/Volumes/DSHTmp',
  redirectProcessTmp: true,
  reapAgeMinutes: 10,
  intervalSeconds: 60,
  reapPrefix: 'dsh-',
  // 默认不让 AI 清理：越线就把内容整盘落到磁盘，最保守。
  aiCleanup: false,
  aiCleanupThresholdPct: 90,
  // 空字符串 = 跟随用户当前选择的模型。
  aiCleanupModel: '',
  notifyOnCleanup: true,
  // 激增注入默认关闭：只在用户明确打开后，才向活跃 Agent 注入清理提示。
  injectOnSurge: false,
  surgeDeltaMb: 256,
  surgeCooldownMinutes: 10,
  // 侧栏那一行用量默认打开：它是本插件最省事的存在感，不必先去配置页开启。
  sidebarUsage: true,
}

/** 阈值百分比的可接受范围。 */
export const THRESHOLD = { min: 50, max: 99, default: 90 }

/** 传给模型的内存盘条目上限；超过就只描述最大的那些。 */
export const ENTRY_LIMIT = 40

/** 一次模型调用（分析 + 决策）的总超时。 */
export const AI_TIMEOUT_MS = 90_000

/** 模型一次最多能要求删除的条目数，防止一个失控回答把整盘清空。 */
export const AI_MAX_DELETIONS = 200

/**
 * 内存盘根下由系统或其它工具持有的名字，永不交给 AI、也不落盘。
 *
 * 除了明确的系统目录，还包含 `.tmpdisk`——TmpDisk 自己写在这个卷上的元数据，
 * 把它搬走会让卷看起来"不属于任何 RAM disk"。
 */
export const PROTECTED_NAMES = ['.fseventsd', '.Spotlight-V100', '.TemporaryItems', '.Trashes', '.tmpdisk']

/**
 * 所有以点开头的条目一律跳过。
 *
 * 与守护脚本 `do_drain()` 的口径一致（它 `case "$(basename "$entry")" in .*) continue`），
 * 理由是这类名字几乎都是系统元数据（`.DS_Store`、`.fseventsd`、`.Spotlight-V100`），
 * 体积可忽略，搬走或删掉只会让 Finder/Spotlight 重建。真正的临时产物（`dsh-*`、
 * 构建目录）不带前导点。
 *
 * @param {string} name 内存盘下一个一级条目名
 * @returns {boolean} true 表示不应被清理
 */
export function isProtectedEntry(name) {
  if (typeof name !== 'string' || name === '') return true
  if (name.startsWith('.')) return true
  return PROTECTED_NAMES.includes(name)
}

/** 模型选择：provider 为空表示"跟随用户当前选择"。 */
/**
 * @typedef {object} ModelChoice
 * @property {string} provider 已注册的 provider 路由 id
 * @property {string} model 该路由下的模型 id
 */

/**
 * 一个可选模型的目录项，供配置页的下拉使用。
 * @typedef {object} ModelCatalogEntry
 * @property {string} provider
 * @property {string} providerName
 * @property {string} model
 * @property {string} name
 */

/**
 * 内存盘用量。
 * @typedef {object} VolumeUsage
 * @property {boolean} mounted
 * @property {string} mount
 * @property {number} totalMb
 * @property {number} usedMb
 * @property {number} freeMb
 * @property {number} pct 已用百分比（0-100，整数）
 */

/**
 * 内存盘根下一个一级条目。
 * @typedef {object} VolumeEntry
 * @property {string} name 一级条目名
 * @property {string} path 绝对路径
 * @property {number} mb 体积（MB，向上取整）
 * @property {number} ageMinutes 距最后修改分钟数
 */

/**
 * GET /dsh-tmp-memdisk/state 的响应体。客户端只依赖这些字段。
 * @typedef {object} StateSnapshot
 * @property {string} at ISO 时间戳
 * @property {VolumeUsage} usage
 * @property {object} policy 本轮生效的策略
 * @property {boolean} policy.aiCleanup
 * @property {number} policy.thresholdPct
 * @property {ModelChoice} policy.model 实际会使用的模型（已解析过"跟随用户"）
 * @property {boolean} policy.notify
 * @property {object} guard 守护与溢出目录状态
 * @property {boolean} guard.mounted
 * @property {number} guard.spillMb
 * @property {number} guard.spillEntries
 * @property {number} guard.reports
 * @property {ModelCatalogEntry[]} models 可选模型目录（已按 provider 分组前的扁平列表）
 * @property {ModelChoice|null} defaultSelection 用户当前选择的模型
 * @property {object|null} lastRun 最近一次评估结果
 */

/**
 * POST /dsh-tmp-memdisk/run 的响应体。
 * @typedef {object} RunResult
 * @property {string} at
 * @property {'ai'|'spill'|'none'} action
 * @property {string} reason 人类可读的原因
 * @property {number} pct 触发时的水位
 * @property {number} freedMb 本轮腾出的空间
 * @property {number} deleted 本轮删除的一级条目数
 * @property {string|null} error 失败原因；null 表示成功
 */

/**
 * POST /dsh-tmp-memdisk/spill/ai-clean 的响应体（手动清理已落盘文件）。
 * @typedef {object} SpillAiResult
 * @property {string} at
 * @property {'spill-ai'} action
 * @property {string} reason 'manual' | 'spill-empty' | 'spill-no-safe-entries'
 * @property {ModelChoice|null} model 本轮实际使用的模型
 * @property {number} deleted 本轮删除的条目数
 * @property {number} freedMb 本轮腾出的空间
 * @property {string} rationale 模型给出的理由
 * @property {string|null} error 失败原因；null 表示成功
 * @property {number} entries 交给模型的条目数
 * @property {number} prunedBuckets 顺手收回的空桶数
 */
