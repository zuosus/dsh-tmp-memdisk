/**
 * 落盘：把内存盘的一级条目整体搬到磁盘溢出目录。
 *
 * 这是"不调模型"那条路的动作，也是 AI 那条路失败后的无损兜底——搬走的内容
 * 仍然在磁盘上，用户随时可以捡回来。所以这里只搬（同设备用 rename，跨设备
 * 退到 `mv` 的复制+删除），不 rm 源、不覆盖已有内容。
 *
 * 跨设备是常态而不是例外：内存盘和 spillRoot 分别在不同文件系统上，
 * `rename(2)` 一定会 EXDEV。所以搬运用的是 `mv` 语义（见 moveEntry）。
 *
 * 单个条目搬不动是常态：正在被写的目录、权限不对的目录、被系统占用的元数据。
 * 这些跳过就好，下一轮再试，绝不因为一项失败就中断整盘。
 */

import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { isProtectedEntry } from './contract.js'
import {
  DEFAULT_REAP_AGE_MINUTES,
  DEFAULT_SPILL_MAX_MB,
  DEFAULT_SPILL_TTL_DAYS,
  planReap,
  planSpillPrune,
  staleEntries,
} from './reclaim.js'
import { measureMb, readSpillStats, readVolumeUsage } from './usage.js'

/** 单个条目的搬运上限：跨文件系统是"复制+删除"，大目录可能要几十秒。 */
const MOVE_TIMEOUT_MS = 300_000

/**
 * 时间戳：ISO 去掉冒号（冒号在 Finder 里会被换成斜杠，路径就断了）。
 * @returns {string}
 */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/**
 * 用 `mv` 搬一个条目。
 *
 * 这是跨文件系统的唯一可行路径：`rename(2)` 在两个设备之间只会返回 EXDEV，
 * 而 `mv` 会退化成"复制 + 删除源"。`--` 用来挡住以 `-` 开头的条目名。
 * @param {string} from
 * @param {string} to
 * @returns {Promise<boolean>}
 */
function moveWithMv(from, to) {
  return new Promise((resolve) => {
    execFile('mv', ['-f', '--', from, to], { timeout: MOVE_TIMEOUT_MS }, (error) => {
      resolve(!error)
    })
  })
}

/**
 * 搬一个一级条目；搬不动返回 false（调用方跳过，下一轮再试）。
 *
 * 同设备走 rename（瞬时、原子）；跨设备（内存盘 → 磁盘，也就是常态）退到 mv。
 * @param {string} from
 * @param {string} to
 * @returns {Promise<boolean>}
 */
async function moveEntry(from, to) {
  try {
    await rename(from, to)
    return true
  } catch (error) {
    const code = error && error.code
    // 只有"换设备了"这类错误才值得尝试复制；权限/不存在之类的重试也没用
    if (code !== 'EXDEV' && code !== 'ENOTSUP' && code !== 'EPERM') return false
    if (await moveWithMv(from, to)) return true
    // mv 超时或中途失败可能留下半个副本：清掉，别让 du 把同一份内容算两遍
    try {
      await rm(to, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响本轮结论 */
    }
    return false
  }
}

/**
 * 把 reason 收拾成能当目录名的一段。reason 里可能出现 `ai-failed:parse:no-json`
 * 这类带冒号、斜杠、空格的字符串，直接拼进路径会造出意料之外的层级。
 * @param {unknown} reason
 * @returns {string}
 */
function safeReason(reason) {
  const text = typeof reason === 'string' ? reason.trim() : ''
  const cleaned = text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return cleaned === '' ? 'manual' : cleaned
}

/**
 * 把内存盘一级条目溢写到 `spillRoot/<时间戳>-<reason>/`。
 * @param {{ mount?: string, spillRoot?: string, reason?: string }} options
 * @returns {Promise<{ moved: number, spilledMb: number, dest: string }>}
 *   `moved` 是真正搬走的条目数；`dest` 为空表示这一轮什么都没搬（也会把
 *   建出来的空目录收回，免得溢出目录里堆一层空目录影响统计）。
 */
export async function spillVolume({ mount, spillRoot, reason } = {}) {
  const nothing = { moved: 0, spilledMb: 0, dest: '' }
  if (typeof mount !== 'string' || mount === '') return nothing
  if (typeof spillRoot !== 'string' || spillRoot === '') return nothing

  // 卷不在就没有"内存盘内容"可搬；statfs 失败即视为未挂载
  const usage = await readVolumeUsage(mount)
  if (!usage.mounted) return nothing

  const dest = join(spillRoot, `${stamp()}-${safeReason(reason)}`)
  try {
    await mkdir(dest, { recursive: true })
  } catch {
    return nothing
  }

  let names = []
  try {
    names = await readdir(mount)
  } catch {
    names = []
  }

  let moved = 0
  for (const name of names) {
    if (isProtectedEntry(name)) continue
    const from = join(mount, name)
    const to = join(dest, name)
    if (await moveEntry(from, to)) moved += 1
  }

  if (moved === 0) {
    try {
      await rm(dest, { recursive: true, force: true })
    } catch {
      /* 收不回去也不影响：下一轮还会有人来搬 */
    }
    return nothing
  }

  return { moved, spilledMb: await measureMb(dest), dest }
}

/**
 * 把模型给出的相对条目名拆成 `[桶, 一级条目]`。
 *
 * 只接受恰好两段、每段都不是点开头 / 受保护名、且不含路径分隔符的名字。所有
 * 拒绝理由都归成 null，由调用方记为失败——模型幻觉出来的路径不能落到磁盘上。
 * @param {unknown} name
 * @returns {[string, string] | null}
 */
function safeRelativeParts(name) {
  if (typeof name !== 'string') return null
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.includes('\\')) return null
  const parts = trimmed.split('/')
  if (parts.length !== 2) return null
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..' || part.includes('..')) return null
    if (isProtectedEntry(part)) return null
  }
  return [parts[0], parts[1]]
}

/**
 * 删除模型点名的已落盘条目。
 *
 * 只删 `spillRoot/<桶>/<一级条目>`：桶必须是一级真实目录（不跟随符号链接），
 * 条目名必须通过 safeRelativeParts。删空的桶顺手收回，避免溢出目录里堆一层
 * 空时间戳目录影响统计。单个条目删不掉是常态（权限、正在被写），跳过即可。
 *
 * @param {{ spillRoot?: string, names?: string[] }} options
 * @returns {Promise<{ deleted: string[], freedMb: number, failed: string[],
 *   prunedBuckets: number }>}
 */
export async function executeSpillDeletions({ spillRoot, names } = {}) {
  const empty = { deleted: [], freedMb: 0, failed: [], prunedBuckets: 0 }
  if (typeof spillRoot !== 'string' || spillRoot === '') return empty

  const requested = Array.isArray(names) ? names : []
  const accepted = []
  const failed = []
  for (const name of requested) {
    const parts = safeRelativeParts(name)
    if (parts === null) {
      failed.push(typeof name === 'string' ? name : String(name))
      continue
    }
    const relative = parts.join('/')
    if (!accepted.includes(relative)) accepted.push(relative)
  }
  if (accepted.length === 0) return { ...empty, failed }

  const before = await readSpillStats(spillRoot)
  const deleted = []
  const touchedBuckets = new Set()
  for (const relative of accepted) {
    const [bucket, child] = relative.split('/')
    const bucketPath = join(spillRoot, bucket)
    let bucketStats
    try {
      bucketStats = await lstat(bucketPath)
    } catch {
      failed.push(relative)
      continue
    }
    // 桶必须是一级真实目录：符号链接可能指向溢出目录之外，删它等于删别处。
    if (!bucketStats.isDirectory() || bucketStats.isSymbolicLink()) {
      failed.push(relative)
      continue
    }
    const target = join(bucketPath, child)
    try {
      await lstat(target)
    } catch {
      failed.push(relative)
      continue
    }
    try {
      await rm(target, { recursive: true, force: true })
      deleted.push(relative)
      touchedBuckets.add(bucket)
    } catch {
      failed.push(relative)
    }
  }

  let prunedBuckets = 0
  for (const bucket of touchedBuckets) {
    const bucketPath = join(spillRoot, bucket)
    try {
      const left = await readdir(bucketPath)
      if (left.length === 0) {
        await rmdir(bucketPath)
        prunedBuckets += 1
      }
    } catch {
      /* 目录可能已被别处删掉；下一轮统计会反映真实状态 */
    }
  }

  const after = await readSpillStats(spillRoot)
  return {
    deleted,
    freedMb: Math.max(0, before.spillMb - after.spillMb),
    failed,
    prunedBuckets,
  }
}

/**
 * 只搬「已经陈旧」的条目：排水不再整盘搬走。
 *
 * 与 spillVolume 的区别只有一条，但它是决定性的：spillVolume 不看年龄，会把
 * 正在跑的构建/测试的目录一起搬走，之后那些进程每次 `open()` 都是 ENOENT
 * （2026-12-01 实测 94 次写里 60 次失败）。这里把「新鲜」当成不可侵犯的边界。
 *
 * 年龄怎么算：先看一级条目自身的 mtime（一次 stat，便宜）；只有当它已经过线时，
 * 才往下看一层子项的最新 mtime——正在写的大目录顶层 mtime 未必更新，但里面的
 * 文件一定是新的。深扫有上限（DEEP_SCAN_LIMIT），扫不完就按「新鲜」处理：
 * 宁可这一轮少搬，也不能搬错。
 *
 * @param {{ mount?: string, spillRoot?: string, ageMinutes?: number, minCount?: number,
 *   reason?: string }} [options]
 * @returns {Promise<{ moved: number, spilledMb: number, dest: string, selected: string[],
 *   staleCount: number }>}
 */
export async function spillStale({ mount, spillRoot, ageMinutes = DEFAULT_REAP_AGE_MINUTES, minCount = 1, reason = 'reap' } = {}) {
  const nothing = { moved: 0, spilledMb: 0, dest: '', selected: [], staleCount: 0 }
  if (typeof mount !== 'string' || mount === '') return nothing
  if (typeof spillRoot !== 'string' || spillRoot === '') return nothing

  const usage = await readVolumeUsage(mount)
  if (!usage.mounted) return nothing

  const entries = await describeEntries(mount, ageMinutes)
  const stale = staleEntries(entries, { ageMinutes })
  const plan = planReap({ stale, minCount })
  if (plan.action !== 'reap') return { ...nothing, staleCount: stale.length }

  const dest = join(spillRoot, `${stamp()}-${safeReason(reason)}`)
  try {
    await mkdir(dest, { recursive: true })
  } catch {
    return { ...nothing, staleCount: stale.length }
  }

  let moved = 0
  for (const name of plan.names) {
    if (isProtectedEntry(name)) continue
    if (await moveEntry(join(mount, name), join(dest, name))) moved += 1
  }
  if (moved === 0) {
    await rm(dest, { recursive: true, force: true }).catch(() => {})
    return { ...nothing, staleCount: stale.length }
  }
  return {
    moved,
    spilledMb: await measureMb(dest),
    dest,
    selected: plan.names,
    staleCount: stale.length,
  }
}

/** 深扫上限：超过这个数量就不再往下看，按「新鲜」保守处理。 */
const DEEP_SCAN_LIMIT = 5000

/**
 * 描述一级条目及其年龄（分钟）。
 *
 * 顶层 mtime 已过线的条目才做一层子扫描：把「里面刚被写过」的目录从候选里
 * 排除掉。这一步是为了让「跑了一小时的测试中途输出一个新文件」不会被误搬。
 *
 * @param {string} mount
 * @param {number} ageMinutes 判定陈旧的门槛，用来决定要不要深扫
 * @returns {Promise<Array<{name: string, ageMinutes: number, mb: number}>>}
 */
async function describeEntries(mount, ageMinutes) {
  let dirents
  try {
    dirents = await readdir(mount, { withFileTypes: true })
  } catch {
    return []
  }

  const now = Date.now()
  const out = []
  let scanned = 0
  for (const dirent of dirents) {
    const name = dirent.name
    if (isProtectedEntry(name)) continue
    const path = join(mount, name)
    let topAge = 0
    try {
      topAge = Math.max(0, Math.round((now - (await stat(path)).mtimeMs) / 60_000))
    } catch {
      continue
    }
    let age = topAge
    if (topAge >= ageMinutes && dirent.isDirectory()) {
      age = Math.min(age, await newestChildAge(path, now, ageMinutes, () => {
        scanned += 1
        return scanned <= DEEP_SCAN_LIMIT
      }))
    }
    out.push({ name, ageMinutes: age, mb: 0 })
  }
  return out
}

/**
 * 一层子项里最新的年龄（分钟）；扫不到或超出预算时返回 ageMinutes（=不算陈旧）。
 * @param {string} dir
 * @param {number} now
 * @param {number} ageMinutes
 * @param {() => boolean} budget
 * @returns {Promise<number>}
 */
async function newestChildAge(dir, now, ageMinutes, budget) {
  let newest = ageMinutes
  let children
  try {
    children = await readdir(dir, { withFileTypes: true })
  } catch {
    return newest
  }
  for (const child of children) {
    if (!budget()) return 0
    try {
      const info = await stat(join(dir, child.name))
      const age = Math.max(0, Math.round((now - info.mtimeMs) / 60_000))
      if (age < newest) newest = age
      if (newest === 0) return 0
    } catch {
      /* 读不到的子项不参与判断 */
    }
  }
  return newest
}

/**
 * 溢出目录清理：按保质期 + 总量上限删掉最旧的桶。
 *
 * 桶名是 `<YYYYMMDD-HHMMSS>-<原因>`，时间戳直接从名字解析（比 mtime 可靠：
 * 搬过来之后 mtime 会被 mv 保留成原文件的）。解析不出来就退回 mtime。
 * 桶数量超过上限时不再逐个 `du`，只按保质期删——一个 tick 不能变成 I/O 风暴。
 *
 * @param {{ spillRoot?: string, maxMb?: number, ttlDays?: number }} [options]
 * @returns {Promise<{ removed: number, freedMb: number, reason: string }>}
 */
export async function pruneSpill({ spillRoot, maxMb = DEFAULT_SPILL_MAX_MB, ttlDays = DEFAULT_SPILL_TTL_DAYS } = {}) {
  const nothing = { removed: 0, freedMb: 0, reason: 'none' }
  if (typeof spillRoot !== 'string' || spillRoot === '') return nothing

  let dirents
  try {
    dirents = await readdir(spillRoot, { withFileTypes: true })
  } catch {
    return nothing
  }
  const buckets = dirents.filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith('.'))
  if (buckets.length === 0) return nothing

  const measure = buckets.length <= 200
  const now = Date.now()
  const described = []
  for (const dirent of buckets) {
    const path = join(spillRoot, dirent.name)
    let created = 0
    const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(dirent.name)
    if (match !== null) {
      created = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]))
    }
    if (created === 0) {
      try {
        created = (await stat(path)).mtimeMs
      } catch {
        created = now
      }
    }
    const ttlDays = Math.max(0, (now - created) / 86_400_000)
    const mb = measure ? await measureMb(path) : 0
    described.push({ name: dirent.name, mb, ttlDays: Math.round(ttlDays * 10) / 10 })
  }

  const plan = planSpillPrune({ spill: described, maxMb, ttlDays })
  if (plan.action !== 'prune') return nothing

  let removed = 0
  for (const name of plan.remove) {
    if (name.includes('/') || name.includes('\\') || name.startsWith('.')) continue
    try {
      await rm(join(spillRoot, name), { recursive: true, force: true })
      removed += 1
    } catch {
      /* 删不掉就下次再删 */
    }
  }
  return { removed, freedMb: plan.freedMb, reason: plan.reason }
}
