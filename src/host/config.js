/**
 * 插件配置 schema。
 *
 * 分两类字段：
 *   * 普通字段（mount、周期、路径）改一次要重载插件才彻底生效，因为它们参与
 *     了重定向与定时器的构造；
 *   * `volatile()` 字段是用户在配置页上当场会拨的开关（是否 AI 清理、阈值、
 *     模型、是否通知）。它们由 Loader 以 `{ get() }` 引用交给插件，改值不重启，
 *     每轮评估时现读。
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULTS, THRESHOLD } from './contract.js'

export const Config = z.object({
  mount: z.string().default(DEFAULTS.mount)
    .description('内存盘挂载点；DSH 进程的 TMPDIR/TMP/TEMP 会指向这里'),
  redirectProcessTmp: z.boolean().default(DEFAULTS.redirectProcessTmp)
    .description('是否把本进程的临时目录重定向到内存盘'),
  reapAgeMinutes: z.number().step(1).min(1).max(1440).default(DEFAULTS.reapAgeMinutes)
    .description('原临时目录里超过多少分钟的 dsh-* 残留算超龄'),
  intervalSeconds: z.number().step(1).min(15).max(3600).default(DEFAULTS.intervalSeconds)
    .description('水位检查周期（秒）'),
  reapPrefix: z.string().default(DEFAULTS.reapPrefix)
    .description('原临时目录里要收割的目录名前缀'),
  guardScript: z.string().default('')
    .description('守护脚本路径；留空则用 $DSH_HOME/plugins/dsh-tmp-memdisk/daemon/tmpguard.sh'),
  spillRoot: z.string().default('')
    .description('磁盘溢出目录；留空则用 $DSH_HOME/plugins/dsh-tmp-memdisk/spill'),
  reportDir: z.string().default('')
    .description('JSON 报告目录；留空则用 $DSH_HOME/plugins/dsh-tmp-memdisk/logs'),

  // ---- 配置页上的实时开关（volatile：改完立即生效，不重启插件）----
  aiCleanup: z.boolean().default(DEFAULTS.aiCleanup).volatile()
    .description('越过阈值时，交给 AI 分析并清理内存盘（关闭则整盘落盘）'),
  aiCleanupThresholdPct: z.number().step(1).min(THRESHOLD.min).max(THRESHOLD.max)
    .default(DEFAULTS.aiCleanupThresholdPct).volatile()
    .description('内存盘已用百分比达到多少时触发清理'),
  aiCleanupModel: z.string().default(DEFAULTS.aiCleanupModel).volatile()
    .description('执行清理的模型，写成 provider/model；留空表示跟随用户当前选择的模型'),
  notifyOnCleanup: z.boolean().default(DEFAULTS.notifyOnCleanup).volatile()
    .description('每次清理后发一条系统通知'),
  injectOnSurge: z.boolean().default(DEFAULTS.injectOnSurge).volatile()
    .description('内存盘用量在短时间内大增时，向活跃 Agent 注入清理提示（默认关闭）'),
  surgeDeltaMb: z.number().step(1).min(1).max(16384).default(DEFAULTS.surgeDeltaMb).volatile()
    .description('用量相对上次采样增加多少 MB 算一次激增'),
  surgeCooldownMinutes: z.number().step(1).min(1).max(1440).default(DEFAULTS.surgeCooldownMinutes).volatile()
    .description('两次激增注入之间的冷却时间（分钟）'),
  sidebarUsage: z.boolean().default(DEFAULTS.sidebarUsage).volatile()
    .description('在左侧栏最下方（More 上方）显示内存盘用量一行，每两秒刷新'),
})

/**
 * 读一个可能是 volatile 包装的字段值。
 * @param {unknown} value 原值：普通字面量或 Loader 给的 `{ get() }` 引用
 * @param {unknown} fallback 读取失败时用的值
 */
export function volatileValue(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof /** @type {any} */ (value).get === 'function') {
    try {
      const live = /** @type {any} */ (value).get()
      return live === undefined ? fallback : live
    } catch {
      return fallback
    }
  }
  return value === undefined ? fallback : value
}

/** 把阈值压回可接受区间，并取整。 */
export function clampThreshold(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return THRESHOLD.default
  return Math.min(THRESHOLD.max, Math.max(THRESHOLD.min, Math.round(number)))
}

/**
 * 解析 `provider/model`。模型 id 本身可能带 `/`（例如 `Qwen/Qwen3.8-Flash-Next`），
 * 所以只在第一个斜杠处切分。
 * @param {string} text
 * @returns {{ provider: string, model: string } | null} 空字符串或格式不完整时为 null
 */
export function parseModelChoice(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return null
  const cut = raw.indexOf('/')
  if (cut <= 0 || cut === raw.length - 1) return null
  return { provider: raw.slice(0, cut), model: raw.slice(cut + 1) }
}

/**
 * 反向拼回 `provider/model`。
 * @param {{ provider?: string, model?: string } | null} choice
 */
export function formatModelChoice(choice) {
  if (!choice || typeof choice.provider !== 'string' || typeof choice.model !== 'string') return ''
  if (choice.provider === '' || choice.model === '') return ''
  return `${choice.provider}/${choice.model}`
}

/**
 * 把 Loader 交给插件的配置归一化成运行时可直接读的对象。
 * @param {Record<string, unknown>} raw apply 收到的 config（可能已被 schema 加默认值）
 * @returns {{ mount: string, redirectProcessTmp: boolean, reapAgeMinutes: number,
 *   intervalSeconds: number, reapPrefix: string, guardScript: string,
 *   spillRoot: string, reportDir: string, aiCleanup: boolean,
 *   aiCleanupThresholdPct: number, aiCleanupModel: string, notifyOnCleanup: boolean }}
 */
export function resolveConfig(raw = {}) {
  const str = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)
  // 小于下限时夹到下限，非数字才退回默认：改动意图比默认值更值得保留。
  const positive = (value, fallback, min) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.max(min, Math.round(number))
  }
  return {
    mount: str(raw.mount, DEFAULTS.mount),
    redirectProcessTmp: volatileValue(raw.redirectProcessTmp, DEFAULTS.redirectProcessTmp) === true,
    reapAgeMinutes: positive(volatileValue(raw.reapAgeMinutes, DEFAULTS.reapAgeMinutes), DEFAULTS.reapAgeMinutes, 1),
    intervalSeconds: positive(volatileValue(raw.intervalSeconds, DEFAULTS.intervalSeconds), DEFAULTS.intervalSeconds, 15),
    reapPrefix: str(raw.reapPrefix, DEFAULTS.reapPrefix),
    guardScript: str(raw.guardScript, ''),
    spillRoot: str(raw.spillRoot, ''),
    reportDir: str(raw.reportDir, ''),
    aiCleanup: volatileValue(raw.aiCleanup, DEFAULTS.aiCleanup) === true,
    aiCleanupThresholdPct: clampThreshold(volatileValue(raw.aiCleanupThresholdPct, DEFAULTS.aiCleanupThresholdPct)),
    aiCleanupModel: str(volatileValue(raw.aiCleanupModel, DEFAULTS.aiCleanupModel), ''),
    notifyOnCleanup: volatileValue(raw.notifyOnCleanup, DEFAULTS.notifyOnCleanup) !== false,
    injectOnSurge: volatileValue(raw.injectOnSurge, DEFAULTS.injectOnSurge) === true,
    surgeDeltaMb: positive(volatileValue(raw.surgeDeltaMb, DEFAULTS.surgeDeltaMb), DEFAULTS.surgeDeltaMb, 1),
    surgeCooldownMinutes: positive(volatileValue(raw.surgeCooldownMinutes, DEFAULTS.surgeCooldownMinutes), DEFAULTS.surgeCooldownMinutes, 1),
    // 默认打开：只有明确写成 false 才算关。
    sidebarUsage: volatileValue(raw.sidebarUsage, DEFAULTS.sidebarUsage) !== false,
  }
}
