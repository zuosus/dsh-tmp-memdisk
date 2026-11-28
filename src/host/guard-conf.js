/**
 * 把插件配置里的阈值同步给守护脚本，避免两套水位互相抢先。
 *
 * 守护（launchd 上的 tmpguard.sh）自己也有 WARN_PCT / CRIT_PCT：它默认在 80%
 * 就强制排水，那样用户设的 90% 永远到不了，AI 清理等于摆设。所以插件激活时
 * 只改这两行：
 *
 *   * 关掉"告警水位"（WARN_PCT=100），不让守护在阈值之前动手；
 *   * AI 清理打开 → 守护在「阈值 + 5」处兜底排水，万一模型调用卡住还有一道闸；
 *   * AI 清理关闭 → 守护就在阈值处落盘，这正是"默认落盘"。
 *
 * 除阈值外还接管 `VOL_NAME`：守护建的卷也必须以 `DSHTmp` 开头，否则重启后
 * 只靠配置与注册表找人，任一失效就认不出来。改名只在**老卷已经卸载**时做——
 * 老卷还挂着的时候改名，守护会按新名字再建一块，内存直接翻倍。
 *
 * 其余行、注释、用户自定义路径一律原样保留；值没变就不写盘。第一次修改前留
 * 一份 `.bak-first-sync`，便于对照。
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'

import { MEMDISK, nameHasPrefix } from './memdisk.js'

/** 守护脚本 conf 里由插件接管的两行。 */
const MANAGED = ['WARN_PCT', 'CRIT_PCT']

/**
 * 计算这一轮希望守护使用的两个阈值。
 * @param {{ aiCleanup: boolean, aiCleanupThresholdPct: number }} cfg
 * @returns {{ warn: number, crit: number }}
 */
export function guardThresholds(cfg) {
  const threshold = Number(cfg?.aiCleanupThresholdPct)
  const base = Number.isFinite(threshold) ? Math.min(99, Math.max(50, Math.round(threshold))) : 90
  if (cfg?.aiCleanup === true) {
    // AI 清理在阈值处动手；守护退到 +5 作为最后一道闸。
    return { warn: 100, crit: Math.min(99, base + 5) }
  }
  return { warn: 100, crit: base }
}

/**
 * 只替换 `KEY=数值` 这一行，保留行尾注释与缩进。
 * @param {string} text 原文件内容
 * @param {string} key 变量名
 * @param {number} value 新值
 * @returns {{ text: string, changed: boolean }}
 */
export function rewriteConf(text, key, value) {
  const pattern = new RegExp(`^(\\s*${key}\\s*=\\s*)(\\d+)(.*)$`, 'm')
  const match = text.match(pattern)
  if (!match) return { text, changed: false }
  if (Number(match[2]) === value) return { text, changed: false }
  return { text: text.replace(pattern, `$1${value}$3`), changed: true }
}

/**
 * 只替换 `KEY=字符串` 这一行，保留原有的引号风格与行尾注释。
 * @param {string} text
 * @param {string} key
 * @param {string} value
 * @returns {{ text: string, changed: boolean }}
 */
export function rewriteConfString(text, key, value) {
  const pattern = new RegExp(`^(\\s*${key}\\s*=\\s*)("?)([^"\\n]*?)("?)(\\s*(?:#.*)?)$`, 'm')
  const match = text.match(pattern)
  if (match === null) return { text, changed: false }
  if (match[3] === value) return { text, changed: false }
  const quote = match[2] === '"' || match[4] === '"' ? '"' : ''
  const replacement = `${match[1]}${quote}${value}${quote}${match[5]}`
  // 用函数形式替换，避免替换串里的 `$` 被当成反向引用
  return { text: text.replace(pattern, () => replacement), changed: true }
}

/**
 * 读一个 `KEY=值` 的当前值（去引号、去注释）。没有这一行时返回空串。
 * @param {string} text
 * @param {string} key
 * @returns {string}
 */
export function readConfValue(text, key) {
  if (typeof text !== 'string' || text === '') return ''
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*("?)([^"\\n]*?)\\1\\s*(?:#.*)?$`, 'm')
  const match = text.match(pattern)
  if (match === null) return ''
  return match[2].trim()
}

/** 路径当前位置上是不是一个挂载目录。 */
function defaultIsMounted(mount) {
  try {
    return existsSync(mount) && statSync(mount).isDirectory()
  } catch {
    return false
  }
}

/**
 * 同步守护 conf：水位阈值 + 卷名前缀。文件不存在（没装守护）时安静跳过。
 * @param {{ guardScript: string }} dirs
 * @param {{ aiCleanup: boolean, aiCleanupThresholdPct: number }} cfg
 * @param {{ isMounted?: (path: string) => boolean }} [deps] 仅测试注入
 * @returns {{ synced: boolean, changed: string[], warnings: string[], path: string }}
 */
export function syncGuardConf(dirs, cfg, deps = {}) {
  const conf = typeof dirs?.guardScript === 'string'
    ? dirs.guardScript.replace(/tmpguard\.sh$/, 'tmpguard.conf')
    : ''
  const result = { synced: false, changed: [], warnings: [], path: conf }
  if (conf === '' || !existsSync(conf)) return result

  let text
  try {
    text = readFileSync(conf, 'utf8')
  } catch {
    return result
  }
  let next = text
  const changed = []
  const warnings = []

  // ---- 1. 水位阈值 ----
  const target = guardThresholds(cfg)
  for (const [index, key] of MANAGED.entries()) {
    const value = index === 0 ? target.warn : target.crit
    const step = rewriteConf(next, key, value)
    next = step.text
    if (step.changed) changed.push(`${key}=${value}`)
  }

  // ---- 2. 卷名前缀 ----
  const currentName = readConfValue(next, 'VOL_NAME')
  const prefix = MEMDISK.namePrefix
  if (currentName !== '' && !nameHasPrefix(currentName, prefix)) {
    // 老卷还挂着就绝不改名：守护会按新名字再建一块，内存翻倍。
    const oldMount = `/Volumes/${currentName}`
    const isMounted = typeof deps.isMounted === 'function' ? deps.isMounted : defaultIsMounted
    let oldMounted = false
    try {
      oldMounted = isMounted(oldMount) === true
    } catch {
      oldMounted = false
    }
    if (oldMounted) {
      warnings.push(`VOL_NAME 未加前缀，但旧卷 ${oldMount} 仍挂载中；卸载后再同步：${currentName}`)
    } else {
      const nameStep = rewriteConfString(next, 'VOL_NAME', prefix)
      next = nameStep.text
      if (nameStep.changed) changed.push(`VOL_NAME=${prefix}`)
      // 只在挂载点就是"老名字的自动挂载点"时才一起改，别擅自搬用户的自定义路径。
      if (readConfValue(next, 'MNT') === oldMount) {
        const mountStep = rewriteConfString(next, 'MNT', `/Volumes/${prefix}`)
        next = mountStep.text
        if (mountStep.changed) changed.push(`MNT=/Volumes/${prefix}`)
      }
    }
  }

  result.warnings = warnings
  if (changed.length === 0) {
    result.synced = true
    return result
  }
  try {
    // 第一次改写前留一份原始 conf，方便用户对照或回滚。
    const backup = `${conf}.bak-first-sync`
    if (!existsSync(backup)) {
      try {
        writeFileSync(backup, text, 'utf8')
      } catch {
        /* 备份失败不影响改写本身 */
      }
    }
    writeFileSync(conf, next, 'utf8')
    result.synced = true
    result.changed = changed
  } catch {
    result.synced = false
    result.changed = []
  }
  return result
}

/**
 * 旧名字保留为别名：调用方只需要阈值同步时仍可直接用。
 * @deprecated 新代码用 `syncGuardConf`，它同时负责卷名前缀。
 */
export const syncGuardThresholds = syncGuardConf
