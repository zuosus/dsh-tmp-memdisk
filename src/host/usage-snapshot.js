/**
 * 侧栏用的轻量用量快照：只 statfs，不起任何子进程。
 *
 * 为什么单独一条链路，而不是复用 engine.buildState()：
 *   * 侧栏那一行常驻、前后台都轮询（默认 2 秒一次），buildState 要清点全部
 *     内存盘（hdiutil/diskutil/ImDisk）、du 溢出目录、列模型目录，一次几十毫秒
 *     到几秒，按那个频率调会把机器的 CPU 和 IO 一起占住；
 *   * buildState 的任何一个子项失败都会让整份快照退化，而侧栏只关心"这卷用了
 *     多少"，不该因为模型目录读不到就整行消失。
 *
 * 因此这里只做两件事：问一次 statfs，拼出名字。缓存与并发合流是行为要求——
 * 同一时刻开几个浏览器标签，磁盘也只该被量一次。
 */

import { readVolumeUsage } from './usage.js'

/** 默认缓存时长：比前端轮询间隔略短，保证看到的永远是"刚量过"的数。 */
const DEFAULT_TTL_MS = 1_500

/**
 * 从一个挂载点里取卷名。
 *
 * macOS/Linux 是路径最后一段（`/Volumes/DSHTmp-2` → `DSHTmp-2`）；Windows 的
 * 挂载点是盘符（`X:\`），最后一段是空串，所以盘符要单独认。取不到就给空串，
 * 由调用方决定显示什么——宁可显示挂载点，也不要编一个名字。
 *
 * @param {unknown} mount
 * @returns {string}
 */
export function volumeNameFromMount(mount) {
  if (typeof mount !== 'string') return ''
  const raw = mount.trim()
  if (raw === '') return ''
  // 盘符：`X:` 或 `X:\`（Windows 上 path.win32 的 dirname/basename 在这里会互相拆台）
  if (/^[a-zA-Z]:[\\/]?$/.test(raw)) return raw.slice(0, 2).toUpperCase()
  const parts = raw.split(/[\\/]+/).filter((part) => part !== '')
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

/** 把任意输入夹成 0–100 的整数；非数字给 0。 */
function clampPct(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.min(100, Math.max(0, Math.round(number)))
}

/** 把任意输入夹成非负整数 MB；非数字给 0。 */
function clampMb(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.round(number)
}

/**
 * 建一个用量快照读取器。
 *
 * @param {object} options
 * @param {(mount: string) => Promise<object>} [options.readUsage] 默认 readVolumeUsage；测试注入确定值
 * @param {() => ({ mount: string, name: string })} [options.target] 每轮现读挂载点与已知卷名
 *   （挂载点可能因为"按名字接回已有卷"而与配置不同，所以不能只算一次）
 * @param {number} [options.ttlMs] 缓存时长；0 表示不缓存
 * @param {() => number} [options.now] 时钟；测试用
 * @returns {{ snapshot: () => Promise<object>, observe: (volumes: unknown) => void }}
 */
export function createUsageSnapshot({ readUsage, target, ttlMs = DEFAULT_TTL_MS, now } = {}) {
  const measure = typeof readUsage === 'function' ? readUsage : readVolumeUsage
  const clock = typeof now === 'function' ? now : Date.now
  const readTarget = typeof target === 'function' ? target : () => ({ mount: '', name: '' })
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.round(ttlMs) : 0

  /** 清点里观察到的"挂载点 → 卷名"，用于 Windows 只有盘符、或卷名与 basename 不同时。 */
  const observed = new Map()
  /** @type {{ at: number, value: object } | null} */
  let cached = null
  /** 同一时刻的并发调用合流到这一个 Promise。 */
  let inflight = null

  /** 记下清点时看到的挂载点与卷名；坏数据一律跳过，不影响取名。 */
  function observe(volumes) {
    const list = Array.isArray(volumes) ? volumes : []
    for (const volume of list) {
      if (volume === null || typeof volume !== 'object') continue
      const mountPoint = typeof volume.mountPoint === 'string' ? volume.mountPoint : ''
      const name = typeof volume.name === 'string' ? volume.name : ''
      if (mountPoint === '' || name === '') continue
      observed.set(mountPoint, name)
    }
  }

  /** 现读一次目标与用量，拼出快照对象。这里不抛：任何失败都变成"未挂载"。 */
  async function build() {
    let desired = { mount: '', name: '' }
    try {
      const resolved = readTarget()
      if (resolved !== null && typeof resolved === 'object') {
        desired = {
          mount: typeof resolved.mount === 'string' ? resolved.mount : '',
          name: typeof resolved.name === 'string' ? resolved.name : '',
        }
      }
    } catch {
      desired = { mount: '', name: '' }
    }

    // 名字优先级：调用方给的 > 清点里同挂载点的 > 挂载点最后一段。
    const name = desired.name !== ''
      ? desired.name
      : (observed.get(desired.mount) ?? volumeNameFromMount(desired.mount))

    const base = {
      at: new Date(clock()).toISOString(),
      mount: desired.mount,
      name,
      mounted: false,
      pct: 0,
      usedMb: 0,
      totalMb: 0,
    }
    if (desired.mount === '') return base

    try {
      const usage = await measure(desired.mount)
      if (usage === null || typeof usage !== 'object') return base
      return {
        ...base,
        mounted: usage.mounted === true,
        pct: clampPct(usage.pct),
        usedMb: clampMb(usage.usedMb),
        totalMb: clampMb(usage.totalMb),
      }
    } catch (error) {
      // 带上原因：前端据此显示"占用未知"，而不是假装 0%。
      return {
        ...base,
        error: String(error && error.message ? error.message : error),
      }
    }
  }

  /** 取一份快照：TTL 内复用缓存，并发调用合流成一次测量。 */
  async function snapshot() {
    const stamp = clock()
    if (cached !== null && stamp - cached.at < ttl) return cached.value
    if (inflight !== null) return inflight
    inflight = build()
      .then((value) => {
        cached = { at: clock(), value }
        return value
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  return { snapshot, observe }
}
