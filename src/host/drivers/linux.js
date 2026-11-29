/**
 * Linux 驱动：用 tmpfs 挂载点当内存盘。
 *
 * 为什么不是 /dev/ram*（brd）：tmpfs 按需增长、可用 swap、无块层开销；brd 是固定
 * 大小的块设备、要再建文件系统、默认只有 16 个，做 TMPDIR 不划算。两者都要
 * root/CAP_SYS_ADMIN，所以"建盘需要提权"这一点无法回避；探测阶段先说清楚，
 * 未提权时清点/用量仍可读，只有创建返回 needs-root，绝不抛异常。
 *
 * 命名沿用插件约定：tmpfs 本身没有卷标（mount 的 source 参数会被忽略），
 * 所以"名字"取挂载目录的 basename，必须以 DSHTmp 开头。清点扫 /proc/mounts
 * （findmnt 不可用时的兜底），size= 由内核在选项里给出；没有 size= 的 tmpfs
 * 容量未知（默认 50% 内存），此时用 statfs 补量。
 *
 * 所有外部命令都走注入的 exec，测试不真的 mount。
 */

import { realExec, trimDetail, mbToSectors, basenameOf } from './exec.js'

export const id = 'linux'
export const kind = 'tmpfs'

/** 挂载点 parent：没配置时把自建盘放在系统临时目录下。 */
export const DEFAULT_PARENT = '/tmp'

const MOUNT_OPTS = 'rw,nosuid,nodev,mode=1777'

// ---- 纯解析函数（测试直接引用） ----

/**
 * 解析 /proc/mounts 的每一行。字段之间按空白切，但路径里的转义空格（\040）
 * 不还原——保持原样即可，basename 仍可用。
 * @param {string} text
 */
export function parseProcMounts(text) {
  if (typeof text !== 'string' || text === '') return []
  const out = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    out.push({ device: parts[0], mount: parts[1], fstype: parts[2], opts: parts[3] ?? '' })
  }
  return out
}

/**
 * 从 `size=<n>[kmg]`（大小写不敏感，k=kib、裸数字=字节）解析出 MB。
 * @param {string} opts
 */
export function sizeOptionMb(opts) {
  if (typeof opts !== 'string') return 0
  const match = /(?:^|,)size=([0-9]+)([kKmMgGtT]?)(?:,|$)/.exec(opts)
  if (match === null) return 0
  const number = Number.parseInt(match[1], 10)
  if (!Number.isFinite(number) || number <= 0) return 0
  const unit = match[2].toLowerCase()
  const multiplier = unit === 'k' ? 1024 : unit === 'm' ? 1024 ** 2 : unit === 'g' ? 1024 ** 3 : unit === 't' ? 1024 ** 4 : 1
  return Math.max(0, Math.round((number * multiplier) / (1024 * 1024)))
}

/**
 * 把 tmpfs 挂载行转成插件统一的 RamDisk 形状。
 * @param {string} text /proc/mounts 或 findmnt 输出
 * @param {{ prefix?: string }} [options]
 */
export function parseTmpfsMounts(text, { prefix = 'DSHTmp' } = {}) {
  const mounts = Array.isArray(text) ? text : parseProcMounts(text)
  const wanted = typeof prefix === 'string' ? prefix.toLowerCase() : 'dshtmp'
  const out = []
  for (const row of mounts) {
    if (String(row.fstype).toLowerCase() !== 'tmpfs') continue
    const mountPoint = String(row.mount ?? '')
    const name = basenameOf(mountPoint)
    const sizeMb = sizeOptionMb(row.opts ?? '')
    const managed = name.toLowerCase().startsWith(wanted)
    const sectors = mbToSectors(sizeMb)
    out.push({
      imagePath: mountPoint, // tmpfs 没有镜像文件，用挂载点当唯一 id
      sectors,
      sizeMb,
      wholeDevice: '',
      volumeDevice: 'tmpfs',
      mountPoint,
      name,
      mounted: true, // /proc/mounts 里的行按定义都是挂着的
      managed,
      matchedByPrefix: managed,
      createdByPlugin: managed,
      source: String(row.device ?? 'tmpfs'),
      opts: String(row.opts ?? ''),
    })
  }
  return out
}

/**
 * 解析 /proc/meminfo 的 MemTotal（kB → MB）。读不到返回 0。
 * @param {string} text
 */
export function physicalMemoryMb(text) {
  if (typeof text !== 'string') return 0
  const match = /^MemTotal:\s*(\d+)\s*kB/im.exec(text)
  if (match === null) return 0
  const kb = Number.parseInt(match[1], 10)
  return Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : 0
}

/**
 * 挂载点必须是绝对路径；去掉末尾重复的斜杠（根目录保留）。
 * @param {unknown} path
 */
export function normalizeMountPath(path) {
  if (typeof path !== 'string') return ''
  const trimmed = path.trim()
  if (!trimmed.startsWith('/')) return ''
  const collapsed = trimmed.replace(/\/+$/, '')
  return collapsed === '' ? '/' : collapsed
}

// ---- 命令形状 ----

/**
 * 各操作的命令。create 用 `mount -t tmpfs -o size=<N>m,... tmpfs <path>`，
 * size 用 m（MiB）后缀，与插件的 MB 口径一致。
 */
export const tmpfsCommands = Object.freeze({
  create({ sizeMb, mount, opts = MOUNT_OPTS }) {
    const size = `${Math.round(Number(sizeMb))}m`
    return {
      file: 'mount',
      args: ['-t', 'tmpfs', '-o', `size=${size},${opts}`, 'tmpfs', mount],
    }
  },
  remove({ mount, lazy = false }) {
    return { file: 'umount', args: lazy ? ['-l', mount] : [mount] }
  },
  /** 优先 findmnt（一行拿到容量）；缺了就 cat /proc/mounts。 */
  list({ useFindmnt = true } = {}) {
    if (useFindmnt) {
      return { file: 'findmnt', args: ['-t', 'tmpfs', '-o', 'SOURCE,TARGET,OPTIONS,FSTYPE'] }
    }
    return { file: 'cat', args: ['/proc/mounts'] }
  },
  /** 重挂改容量（不丢数据）；目前仅供手工调用，创建流程不用。 */
  resize({ sizeMb, mount }) {
    return { file: 'mount', args: ['-o', `remount,size=${Math.round(Number(sizeMb))}m`, mount] }
  },
})

// ---- 驱动对象：memdisk.js 通过这些方法和 macOS/Windows 驱动对齐 ----

/** 把进程 uid 夹成合法的 chown 值；非 root 时为 0 也不影响命令形状。 */
function ownerOpts() {
  try {
    const uid = typeof process !== 'undefined' && typeof process.getuid === 'function' ? process.getuid() : 0
    return Number.isInteger(uid) ? `,uid=${uid},gid=${uid}` : ''
  } catch {
    return ''
  }
}

/**
 * 探测 Linux 驱动可用性。
 * @param {{ exec?: Function, uid?: number, procPath?: string }} [options]
 */
export async function detect({ exec = realExec, uid, procPath = '/proc/meminfo' } = {}) {
  let who = uid
  if (typeof who !== 'number') {
    try {
      who = typeof process !== 'undefined' && typeof process.getuid === 'function' ? process.getuid() : -1
    } catch {
      who = -1
    }
  }
  const readable = await exec({ file: 'cat', args: [procPath] }).then((r) => r.code === 0).catch(() => false)
  if (!readable) return { ok: false, reason: 'cannot read /proc/meminfo', needsRoot: who !== 0 }
  if (who !== 0) {
    return { ok: false, reason: 'creating a tmpfs requires root / CAP_SYS_ADMIN', needsRoot: true }
  }
  return { ok: true, reason: '', needsRoot: false }
}

/**
 * 计算容量上限：硬上限与物理内存一半中较小者。
 * @param {{ exec?: Function, hardCapMb?: number, procPath?: string }} [options]
 */
export async function limits({ exec = realExec, hardCapMb = 16 * 1024, minMb = 64, defaultMb = 2000, procPath = '/proc/meminfo' } = {}) {
  let physical = 0
  try {
    const result = await exec({ file: 'cat', args: [procPath] })
    physical = physicalMemoryMb(result.stdout)
  } catch {
    physical = 0
  }
  const half = physical > 0 ? Math.floor(physical / 2) : hardCapMb
  const maxMb = Math.max(minMb, Math.min(hardCapMb, half))
  return { minMb, maxMb, defaultMb: Math.min(maxMb, Math.max(minMb, defaultMb)) }
}

/**
 * 清点当前 tmpfs 挂载，映射成 memdisk.js 认识的形状。
 * @param {{ exec?: Function, prefix?: string }} [options]
 */
export async function list({ exec = realExec, prefix = 'DSHTmp' } = {}) {
  let text = ''
  try {
    const found = await exec(tmpfsCommands.list({ useFindmnt: false }))
    if (found.code === 0 && found.stdout !== '') text = found.stdout
  } catch {
    text = ''
  }
  const mounts = parseTmpfsMounts(text, { prefix })
  return mounts.map((m) => ({
    ...m,
    imagePath: m.mountPoint,
    // size= 缺失时容量未知；statfs 补量在 usage() 里做，这里给 0 表示未知
    sizeMb: m.sizeMb,
  }))
}

/**
 * 读一块 tmpfs 的用量。优先 Node 原生 statfs（与 usage.js 同口径），
 * 注入 statfs 便于测试。
 * @param {string} mount
 * @param {{ statfs?: Function }} [options]
 */
export async function usage(mount, { statfs } = {}) {
  const empty = { mounted: false, mount, totalMb: 0, usedMb: 0, freeMb: 0, pct: 0 }
  if (typeof mount !== 'string' || mount === '') return empty
  const read = typeof statfs === 'function' ? statfs : (await import('node:fs/promises')).statfs
  let info
  try {
    info = await read(mount)
  } catch {
    return empty
  }
  const blockSize = Number(info.bsize ?? info.frsize) || 0
  const blocks = Number(info.blocks) || 0
  const free = Number(info.bfree) || 0
  if (blockSize <= 0 || blocks <= 0) return { ...empty, mounted: true }
  const totalMb = Math.round((blocks * blockSize) / (1024 * 1024))
  const freeMb = Math.round((free * blockSize) / (1024 * 1024))
  const usedMb = Math.max(0, totalMb - freeMb)
  const pct = totalMb > 0 ? Math.min(100, Math.max(0, Math.round((usedMb / totalMb) * 100))) : 0
  return { mounted: true, mount, totalMb, usedMb, freeMb, pct }
}

/**
 * 建一块 tmpfs。失败时尽力 umount 刚挂的目录，不留孤儿挂载。
 * @param {{ sizeMb: number, mount?: string, name?: string, prefix?: string,
 *   exec?: Function, registryPath?: string }} options
 */
export async function create(options = {}) {
  const { exec = realExec } = options
  const sizeMb = Math.round(Number(options.sizeMb))
  if (!Number.isFinite(sizeMb) || sizeMb <= 0) {
    return { ok: false, error: 'bad-size', detail: 'size must be a positive number of MB' }
  }
  const prefix = typeof options.prefix === 'string' ? options.prefix : 'DSHTmp'
  const mount = normalizeMountPath(options.mount ?? '')
  if (mount === '') return { ok: false, error: 'bad-mount', detail: 'mount path must be absolute' }
  const name = basenameOf(mount)
  if (!name.toLowerCase().startsWith(prefix.toLowerCase())) {
    return { ok: false, error: 'bad-name', detail: `mount directory must start with ${prefix}` }
  }

  // 探测提权：未提权时直接给明确错误，不浪费一次注定失败的 mount。
  const probe = await detect({ exec, uid: options.uid, procPath: options.procPath ?? '/proc/meminfo' })
  if (!probe.ok) return { ok: false, error: probe.needsRoot ? 'needs-root' : 'probe-failed', detail: probe.reason }

  // 建父目录（mkdir 走 exec，测试注入即可）
  const mkdir = await exec({ file: 'mkdir', args: ['-p', mount] }).catch(() => ({ code: 1, stderr: '' }))
  if (mkdir.code !== 0) {
    return { ok: false, error: 'mkdir-failed', detail: trimDetail(mkdir.stderr || `mkdir -p ${mount} failed`) }
  }
  const cmd = tmpfsCommands.create({ sizeMb, mount, opts: MOUNT_OPTS + ownerOpts() })
  const result = await exec(cmd).catch((error) => ({ code: 1, stdout: '', stderr: String(error?.message ?? error) }))
  if (result.code !== 0) {
    // 已经挂过就先 umount，避免叠加挂载
    await exec(tmpfsCommands.remove({ mount })).catch(() => {})
    return { ok: false, error: 'mount-failed', detail: trimDetail(result.stderr || `mount tmpfs failed`) }
  }
  return {
    ok: true,
    name,
    mountPoint: mount,
    device: 'tmpfs',
    wholeDevice: '',
    volumeDevice: 'tmpfs',
    sizeMb,
    sectors: mbToSectors(sizeMb),
    mounted: true,
    recorded: false,
    error: null,
    detail: '',
    cmd: [cmd.file, ...cmd.args],
  }
}

/** 删除（umount）一块 tmpfs。 */
export async function remove({ mount, exec = realExec, lazy = false } = {}) {
  const cmd = tmpfsCommands.remove({ mount, lazy })
  const result = await exec(cmd).catch((error) => ({ code: 1, stderr: String(error?.message ?? error) }))
  return { ok: result.code === 0, error: result.code === 0 ? null : 'umount-failed', detail: result.code === 0 ? '' : trimDetail(result.stderr) }
}

export const driver = { id, kind, detect, limits, list, usage, create, remove }
export default driver
