/**
 * 回收策略：从内存盘里挑出「可以安全搬走」的条目，以及溢出目录的清理计划。
 *
 * 这一层是**纯函数、零 IO**：不读目录、不算 du、不看时钟（年龄与时间由调用方给），
 * 所以它能在裸 Node 里单测，也能被宿主插件与守护脚本两条路共用同一份判断——
 * 「谁该被搬走」只应该有一个答案。
 *
 * ## 为什么不再「整盘搬走」，也不再「等空闲」
 *
 * 老实现只有一档：越过水位且判定空闲时，把内存盘的**所有**一级条目搬到磁盘。
 * 两个实测后果（2026-12-01，96MB 一次性内存盘，真实 tmpguard.sh）：
 *
 *   1. 持续写入时「空闲」永远不成立，于是全程只打印
 *      「CRITICAL 但仍有写入活动，等空闲再排水」——卷一路涨到 ENOSPC，
 *      写入方在第 46 个文件（92MB/97%）拿到 `No space left on device`。
 *      等空闲在真实的「两个会话同时跑测试」场景里等价于永不动作。
 *   2. 真排水时把正在跑的任务的目录也搬走：进程手里已打开的 fd 还能写，
 *      但之后每一次 `open()` 都是 ENOENT——一次 14 秒的写入实测 94 次尝试里
 *      60 次 `FileNotFoundError`。排水本来是为了保护测试，结果成了打断测试。
 *
 * 所以策略改成按**年龄**切：只搬「已经超过 reapAgeMinutes 没人动过」的条目。
 * 正在写的人手里永远是新鲜条目，不会被碰；越线时不必等空闲，因为要搬的东西
 * 本来就已经死了。
 *
 * ## 为什么溢出目录也要有上限
 *
 * 搬走不是删除，磁盘上的溢出目录只增不减（本机实测躺着 992MB）。搬得越准，
 * 越要管住它的总量与保质期，否则「保护内存盘」会变成「慢慢占满系统盘」。
 *
 * @module dsh-tmp-memdisk/reclaim
 */

/** 条目默认多久没被动过才算陈旧（分钟）。与 config.js 的 reapAgeMinutes 一致。 */
export const DEFAULT_REAP_AGE_MINUTES = 10

/** 攒够多少个陈旧条目才值得动一次手。一次测试跑完通常留下上百个。 */
export const DEFAULT_REAP_MIN_COUNT = 200

/** 溢出目录默认上限（MB）与保质期（天）。 */
export const DEFAULT_SPILL_MAX_MB = 2048
export const DEFAULT_SPILL_TTL_DAYS = 7

/** 有限正数回退：NaN / Infinity / 负数字符串都不该把策略带偏。 */
function positive(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return number
}

/**
 * 只留「名字非空 + 年龄是可用的非负数」的条目。
 *
 * 年龄读不到（undefined / NaN / 字符串）一律当**新鲜**处理：拿不准就不动，
 * 宁可留着也不能把一个还在写的目录搬走。
 *
 * @param {Array<{name?: string, ageMinutes?: number, mb?: number}>} entries
 * @returns {Array<{name: string, ageMinutes: number, mb: number}>}
 */
function usable(entries) {
  const list = Array.isArray(entries) ? entries : []
  const out = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.name !== 'string' || entry.name === '') continue
    const age = entry.ageMinutes
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) continue
    const mb = Number(entry.mb)
    out.push({ name: entry.name, ageMinutes: age, mb: Number.isFinite(mb) && mb > 0 ? mb : 0 })
  }
  return out
}

/**
 * 挑出陈旧条目（年龄 >= ageMinutes）。恰好等于阈值算陈旧。
 *
 * @param {Array<object>} entries 一级条目（形如 usage.js 的 listVolumeEntries 输出）
 * @param {{ ageMinutes?: number }} [options]
 * @returns {Array<{name: string, ageMinutes: number, mb: number}>}
 */
export function staleEntries(entries, { ageMinutes = DEFAULT_REAP_AGE_MINUTES } = {}) {
  const limit = positive(ageMinutes, DEFAULT_REAP_AGE_MINUTES)
  return usable(entries).filter((entry) => entry.ageMinutes >= limit)
}

/**
 * 排水决策：这一轮该搬哪些条目。
 *
 * 优先级只有一条硬规则——**只搬陈旧的**；在此之上按水位决定「现在动不动」：
 *
 *   pct < warn            → 不动（below-warn）
 *   没有陈旧条目          → 不动（no-stale）——但要能说出来，别静默等
 *   pct >= crit           → 立刻搬陈旧的（critical），**不看是否空闲**
 *   warn <= pct < crit    → 空闲时搬（warn-idle），忙时让路（warn-busy）
 *
 * @param {{ pct?: number, critPct?: number, warnPct?: number, idle?: boolean,
 *   stale?: Array<object> }} [input]
 * @returns {{ action: 'none' | 'drain', reason: string, names: string[] }}
 */
export function planDrain({ pct, critPct = 85, warnPct = 55, idle = false, stale = [] } = {}) {
  const names = usable(stale).map((entry) => entry.name)
  const used = Number(pct)
  const usedPct = Number.isFinite(used) ? used : 0
  const crit = positive(critPct, 85)
  const warn = positive(warnPct, 55)

  if (usedPct < warn) return { action: 'none', reason: 'below-warn', names: [] }
  // 越线了却没有可搬的东西：这是「容量告急但无计可施」，必须能被上层记下来。
  if (names.length === 0) return { action: 'none', reason: 'no-stale', names: [] }
  if (usedPct >= crit) return { action: 'drain', reason: 'critical', names }
  if (idle === true) return { action: 'drain', reason: 'warn-idle', names }
  return { action: 'none', reason: 'warn-busy', names: [] }
}

/**
 * 日常收割：不与水位挂钩的房子打扫。
 *
 * 别的程序的残留（一次测试跑完留下的上百个 `dsh-*` 目录）会在内存盘里静静堆积，
 * 而水位可能长期只有 20%，永远等不到排水。攒够 minCount 个陈旧条目就清一批，
 * 让内存盘的条目数不随时间单调增长。
 *
 * @param {{ stale?: Array<object>, minCount?: number }} [input]
 * @returns {{ action: 'none' | 'reap', reason: string, names: string[] }}
 */
export function planReap({ stale = [], minCount = DEFAULT_REAP_MIN_COUNT } = {}) {
  const names = usable(stale).map((entry) => entry.name)
  const min = Math.floor(positive(minCount, DEFAULT_REAP_MIN_COUNT))
  if (names.length === 0) return { action: 'none', reason: 'empty', names: [] }
  if (names.length < min) return { action: 'none', reason: 'below-min', names: [] }
  return { action: 'reap', reason: 'batch', names }
}

/**
 * 溢出目录清理计划：先按保质期删过期，再按总量上限从最旧的删到上限以内。
 *
 * 两步而不是一步：过期是「已经不想要了」，超限是「磁盘要紧」，两者的理由要能
 * 分开报出来，否则用户看到「删了 900MB」不知道是自己设的哪条规则干的。
 *
 * @param {{ spill?: Array<{name?: string, mb?: number, ttlDays?: number}>,
 *   maxMb?: number, ttlDays?: number }} [input]
 * @returns {{ action: 'none' | 'prune', reason: string, remove: string[], freedMb: number }}
 */
export function planSpillPrune({ spill = [], maxMb = DEFAULT_SPILL_MAX_MB, ttlDays = DEFAULT_SPILL_TTL_DAYS } = {}) {
  const cap = positive(maxMb, DEFAULT_SPILL_MAX_MB)
  const ttl = positive(ttlDays, DEFAULT_SPILL_TTL_DAYS)
  const list = []
  for (const entry of Array.isArray(spill) ? spill : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.name !== 'string' || entry.name === '') continue
    const mb = Number(entry.mb)
    const age = Number(entry.ttlDays)
    list.push({
      name: entry.name,
      mb: Number.isFinite(mb) && mb > 0 ? mb : 0,
      ttlDays: Number.isFinite(age) && age >= 0 ? age : 0,
    })
  }

  const remove = []
  let freedMb = 0
  let reason = 'none'

  const keep = []
  for (const entry of list) {
    if (entry.ttlDays >= ttl) {
      remove.push(entry.name)
      freedMb += entry.mb
    } else {
      keep.push(entry)
    }
  }
  if (remove.length > 0) reason = 'ttl'

  let total = keep.reduce((sum, entry) => sum + entry.mb, 0)
  if (total > cap) {
    // 最旧优先：ttlDays 越大越旧（调用方给的是「距今多少天」）。
    const oldestFirst = [...keep].sort((left, right) => right.ttlDays - left.ttlDays)
    for (const entry of oldestFirst) {
      if (total <= cap) break
      remove.push(entry.name)
      freedMb += entry.mb
      total -= entry.mb
    }
    reason = reason === 'ttl' ? 'ttl+size' : 'size'
  }

  return {
    action: remove.length > 0 ? 'prune' : 'none',
    reason,
    remove,
    freedMb: Math.round(freedMb * 10) / 10,
  }
}
