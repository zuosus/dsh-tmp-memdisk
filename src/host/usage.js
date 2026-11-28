/**
 * 只读测量：内存盘用量、一级条目清单、溢出目录统计、报告计数。
 *
 * 这里只读不写，也不改任何状态，因此可以在任意时刻（包括状态接口、AI 提示词
 * 构造、通知文案）反复调用。所有测量都对"卷不在"这种情况保持沉默：返回零值
 * 而不是抛异常，让上层用 `mounted` 字段决定怎么呈现。
 *
 * 体积一律用系统自带的 `du -sm`（MB，向上取整）量：条目可能是一个装着几十万
 * 小文件的目录，自己递归 stat 既慢又和 `df` 的口径对不上。
 */

import { execFile } from 'node:child_process'
import { readdir, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'

import { ENTRY_LIMIT, isProtectedEntry } from './contract.js'

const MB = 1024 * 1024
const DU_TIMEOUT_MS = 10_000
const DU_MAX_BUFFER = 8 * 1024 * 1024
/** 一次 du 调用最多带多少个路径，避免命令行过长。 */
const DU_BATCH = 64

/**
 * 调一次 du，把 stdout 原样拿回来。
 *
 * 不用 promisify：du 遇到读不动的子项会以退出码 1 结束，但 stdout 里已经有
 * 能算的部分，promisify 会把这些结果一起丢掉。这里只关心能解析出来的行。
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function du(args) {
  return new Promise((resolve) => {
    execFile('du', args, { timeout: DU_TIMEOUT_MS, maxBuffer: DU_MAX_BUFFER }, (error, stdout) => {
      resolve(typeof stdout === 'string' ? stdout : '')
    })
  })
}

/**
 * 解析 `du -sm` 的输出。
 *
 * 每行是 `<MB>\t<路径>`；路径本身可能带空格（条目名里空格很常见），所以只按
 * 第一段空白切，剩下整段都算路径。读不动的行（截断、二进制乱码）直接跳过。
 * @param {string} stdout
 * @param {Map<string, number>} into
 */
function parseDu(stdout, into) {
  for (const raw of stdout.split('\n')) {
    const line = raw.trimEnd()
    if (line === '') continue
    const match = /^(\d+)[\t ]+(.+)$/.exec(line)
    if (!match) continue
    const mb = Number.parseInt(match[1], 10)
    const path = match[2]
    if (!Number.isFinite(mb) || path === '') continue
    // du 会把软链接之类原样回显，这里按原始路径登记，调用方按同一路径取
    into.set(path, Math.max(0, mb))
  }
}

/**
 * 量一个路径的体积（MB）。量不到就当 0。
 * @param {string} path
 * @returns {Promise<number>}
 */
export async function measureMb(path) {
  if (typeof path !== 'string' || path === '') return 0
  const sizes = new Map()
  parseDu(await du(['-sm', path]), sizes)
  return sizes.get(path) ?? 0
}

/**
 * 批量量体积：一次 du 带多个路径，比逐个起进程快得多。
 * @param {string[]} paths
 * @returns {Promise<Map<string, number>>}
 */
async function measureMany(paths) {
  const sizes = new Map()
  const chunks = []
  for (let i = 0; i < paths.length; i += DU_BATCH) chunks.push(paths.slice(i, i + DU_BATCH))
  await Promise.all(chunks.map(async (chunk) => {
    parseDu(await du(['-sm', ...chunk]), sizes)
  }))
  return sizes
}

/**
 * 读内存盘用量。
 * @param {string} mount 挂载点
 * @returns {Promise<import('./contract.js').VolumeUsage>}
 */
export async function readVolumeUsage(mount) {
  const empty = {
    mounted: false,
    mount: typeof mount === 'string' ? mount : '',
    totalMb: 0,
    usedMb: 0,
    freeMb: 0,
    pct: 0,
  }
  if (typeof mount !== 'string' || mount === '') return empty

  let info
  try {
    info = await statfs(mount)
  } catch {
    return empty
  }

  const blockSize = Number(info.bsize) || 0
  const blocks = Number(info.blocks) || 0
  const freeBlocks = Number(info.bfree) || 0
  if (blockSize <= 0 || blocks <= 0) return { ...empty, mounted: true }

  // 已用按 blocks-bfree 算，这样 used+free 正好等于 total，不受 bavail 影响
  const totalMb = Math.round((blocks * blockSize) / MB)
  const freeMb = Math.round((freeBlocks * blockSize) / MB)
  const usedMb = Math.max(0, totalMb - freeMb)
  const pct = totalMb > 0 ? Math.min(100, Math.max(0, Math.round((usedMb / totalMb) * 100))) : 0
  return { mounted: true, mount, totalMb, usedMb, freeMb, pct }
}

/**
 * 列内存盘根下的一级条目，按体积降序。
 *
 * 受保护的条目（点开头一律跳过，外加 PROTECTED_NAMES）永远不出现：它们既不该
 * 交给模型看，也不该被统计进"能清掉的东西"。
 * @param {string} mount 挂载点
 * @param {{ limit?: number }} [options]
 * @returns {Promise<import('./contract.js').VolumeEntry[]>}
 */
export async function listVolumeEntries(mount, { limit = ENTRY_LIMIT } = {}) {
  if (typeof mount !== 'string' || mount === '') return []

  let dirents
  try {
    dirents = await readdir(mount, { withFileTypes: true })
  } catch {
    return []
  }

  const names = dirents
    .map((dirent) => dirent.name)
    .filter((name) => !isProtectedEntry(name))
  const paths = names.map((name) => join(mount, name))
  const sizes = await measureMany(paths)

  const now = Date.now()
  const described = await Promise.all(paths.map(async (path, index) => {
    let ageMinutes = 0
    try {
      const stats = await stat(path)
      ageMinutes = Math.max(0, Math.round((now - stats.mtimeMs) / 60_000))
    } catch {
      ageMinutes = 0
    }
    return { name: names[index], path, mb: sizes.get(path) ?? 0, ageMinutes }
  }))

  described.sort((a, b) => {
    if (b.mb !== a.mb) return b.mb - a.mb
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })

  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : ENTRY_LIMIT
  return described.slice(0, cap)
}

/**
 * 列磁盘溢出目录里已落盘的临时条目，供手动 AI 清理使用。
 *
 * 溢出目录的结构是 `spillRoot/<时间戳>-<原因>/<一级条目>`；模型需要看见真实的
 * 临时目录名才有判断依据，所以这里把两层拍平成 `桶/条目` 的相对名。受保护名
 * （点开头与 PROTECTED_NAMES）在两层都跳过：它们既不该交给模型，也不该被统计。
 *
 * 按修改时间从旧到新取前 `limit` 个：最旧的临时产物最可能已经没人用，而且
 * 不必为可能存在的几万个条目逐个 `du`。返回的 `mb` 只对选中的条目测量。
 *
 * @param {string} spillRoot
 * @param {{ limit?: number }} [options]
 * @returns {Promise<Array<{ name: string, bucket: string, child: string,
 *   path: string, mb: number, ageMinutes: number }>>}
 */
export async function listSpillEntries(spillRoot, { limit = ENTRY_LIMIT } = {}) {
  if (typeof spillRoot !== 'string' || spillRoot === '') return []

  let buckets
  try {
    buckets = await readdir(spillRoot, { withFileTypes: true })
  } catch {
    return []
  }

  const candidates = []
  for (const bucket of buckets) {
    if (!bucket.isDirectory() || isProtectedEntry(bucket.name)) continue
    const bucketPath = join(spillRoot, bucket.name)
    let children
    try {
      children = await readdir(bucketPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (isProtectedEntry(child.name)) continue
      const path = join(bucketPath, child.name)
      let stats
      try {
        stats = await stat(path)
      } catch {
        continue
      }
      candidates.push({
        bucket: bucket.name,
        child: child.name,
        name: `${bucket.name}/${child.name}`,
        path,
        mtimeMs: stats.mtimeMs,
      })
    }
  }

  candidates.sort((left, right) => {
    if (left.mtimeMs !== right.mtimeMs) return left.mtimeMs - right.mtimeMs
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  })

  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : ENTRY_LIMIT
  const selected = candidates.slice(0, cap)
  if (selected.length === 0) return []

  const sizes = await measureMany(selected.map((entry) => entry.path))
  const now = Date.now()
  return selected.map((entry) => ({
    name: entry.name,
    bucket: entry.bucket,
    child: entry.child,
    path: entry.path,
    mb: sizes.get(entry.path) ?? 0,
    ageMinutes: Math.max(0, Math.round((now - entry.mtimeMs) / 60_000)),
  }))
}

/**
 * 读溢出目录的统计：总体积与一级条目数。
 * @param {string} spillRoot
 * @returns {Promise<{ spillMb: number, spillEntries: number }>}
 */
export async function readSpillStats(spillRoot) {
  const zero = { spillMb: 0, spillEntries: 0 }
  if (typeof spillRoot !== 'string' || spillRoot === '') return zero

  let dirents
  try {
    dirents = await readdir(spillRoot, { withFileTypes: true })
  } catch {
    return zero
  }
  const spillMb = await measureMb(spillRoot)
  return { spillMb, spillEntries: dirents.length }
}

/**
 * 数一下报告目录里有多少份 JSON（守护写的 `report-*.json` 与插件写的
 * `plugin-*.json` 都算）。目录不在就是 0。
 * @param {string} reportDir
 * @returns {Promise<number>}
 */
export async function countReports(reportDir) {
  if (typeof reportDir !== 'string' || reportDir === '') return 0
  try {
    const dirents = await readdir(reportDir, { withFileTypes: true })
    return dirents.filter((dirent) => !dirent.isDirectory() && dirent.name.endsWith('.json')).length
  } catch {
    return 0
  }
}
