/**
 * 容量激增检测。
 *
 * 只看「相对上一次采样的增量」，不看绝对水位——一次测试/构建把内存盘从
 * 20% 冲到 60% 就值得提醒，虽然还没到清理阈值。用量下降只更新基线，不算激增。
 *
 * 状态只存在内存里：重启后的第一次采样没有基线，不会误报。冷却时间到后
 * 下一次达阈值的增量会再次触发。配置是 volatile 的，每轮可重新注入。
 */

const MINUTE_MS = 60_000

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.round(n)) : fallback
}

/**
 * @param {{ deltaMb?: number, cooldownMinutes?: number, enabled?: boolean,
 *   now?: () => number }} options
 */
export function createSurgeDetector(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  let deltaMb = positiveInt(options.deltaMb, 0)
  let cooldownMs = positiveInt(options.cooldownMinutes, 10) * MINUTE_MS
  let enabled = options.enabled !== false

  /** @type {{ usedMb: number, at: number } | null} */
  let baseline = null
  /** @type {number | null} */
  let lastFiredAt = null

  /** volatile 配置每轮现读后重整，不重建检测器以免丢掉基线与冷却。 */
  function configure(next = {}) {
    deltaMb = positiveInt(next.deltaMb, 0)
    cooldownMs = positiveInt(next.cooldownMinutes, 10) * MINUTE_MS
    enabled = next.enabled !== false
  }

  /**
   * @param {{ usedMb?: number, at?: number }} sample
   * @returns {{ surge: boolean, reason?: string, deltaMb?: number, usedMb?: number }}
   */
  function observe(sample = {}) {
    const usedMb = Number(sample.usedMb)
    if (!Number.isFinite(usedMb) || usedMb < 0) return { surge: false, reason: 'invalid-sample' }
    const at = Number.isFinite(Number(sample.at)) ? Number(sample.at) : now()

    // 关闭开关也持续更新基线，重新打开时不会拿旧值误判。
    if (!enabled || deltaMb <= 0) {
      baseline = { usedMb, at }
      return { surge: false, reason: 'disabled' }
    }

    if (baseline === null) {
      baseline = { usedMb, at }
      return { surge: false, reason: 'baseline' }
    }

    const delta = usedMb - baseline.usedMb
    baseline = { usedMb, at }
    if (delta < deltaMb) return { surge: false, reason: 'below-threshold' }
    if (lastFiredAt !== null && at - lastFiredAt < cooldownMs) return { surge: false, reason: 'cooldown' }

    lastFiredAt = at
    return { surge: true, deltaMb: delta, usedMb }
  }

  return { configure, observe }
}
