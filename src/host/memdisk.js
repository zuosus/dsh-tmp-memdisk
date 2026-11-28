/**
 * 内存盘（memdisk）清点与管理：本插件用 `hdiutil attach -nomount ram://N`
 * 建出来的 APFS RAM disk 的完整生命周期。
 *
 * 配置页要回答两个问题：
 *   1. 现在系统里有哪些本插件创建/管理的内存盘？（清点）
 *   2. 没有的话，按用户指定的大小建一块。（创建）
 *
 * 清点靠 `hdiutil info -plist` 里 `image-path` 以 `ram://` 开头的镜像块，再用
 * 三条线索判定归属：当前配置的挂载点、守护 conf 里的卷名（含 basename）、以及
 * 本插件自己写的注册表（`memdisks.json`，记录插件亲手 attach 过的设备）。守护
 * 脚本建的卷不在注册表里，但挂着配置的挂载点或叫配置的卷名，同样算"管理的"。
 *
 * 创建复刻 tmpguard.sh 的两步（attach -nomount + diskutil eraseDisk APFS），
 * 成功后把设备记进注册表，配置页下次就能认出它。任何一步失败都要把刚建出来的
 * 卷 detach 掉，不留孤儿 RAM disk 占着内存。
 *
 * 非 macOS（或 hdiutil 不存在）时全链路安静降级：清点返回空表加错误码，创建
 * 返回 unsupported，不抛异常、不阻塞状态接口。
 */

import { execFile, execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { platform } from 'node:os'

import { parsePlist } from './plist.js'

/** 解析器在 plist.js；这里重导出，调用方仍然只 import memdisk.js。 */
export { parsePlist }

/** hdiutil info / attach / detach 的超时。attach 建 2GB 卷在 Mac 上要 1–3 秒。 */
const HDI_TIMEOUT_MS = 30_000
const DISKUTIL_TIMEOUT_MS = 30_000

/** 模块级常量：容量边界与注册表形状，测试引用它，避免两边各写一份。 */
export const MEMDISK = {
  /** 最小容量（MB）：再小就没有实用价值了。 */
  minMb: 64,
  /** 硬上限（MB）：16GB，再大对临时产物没有意义，还抢物理内存。 */
  maxMb: 16 * 1024,
  /** conf 读不到时的默认容量（MB），与 tmpguard.conf 的默认 2GB 一致。 */
  defaultMb: 2000,
  /** 注册表最多记多少条，防止无限增长。 */
  registryCap: 32,
  /**
   * 本插件创建的卷名一律以此开头。这是"重启后能找回"的唯一约定：
   * DSH 重启、注册表丢失、甚至换了一份配置，都还能靠 `hdiutil info` 里的卷名
   * 认出哪些盘是本插件建的，然后直接挂接过去，而不是再建一块。
   */
  namePrefix: 'DSHTmp',
  /** 建完卷后等它挂上再确认，最多试几轮。 */
  mountRetries: 5,
  /** 每轮之间等多久（ms）。 */
  mountRetryDelayMs: 1_000,
}

// ---- exec 注入点 ----

/**
 * 统一的命令调用形状，测试里用假 exec 替掉。
 * @typedef {object} ExecRequest
 * @property {string} file 可执行文件，如 'hdiutil'
 * @property {string[]} args
 * @typedef {object} ExecResult
 * @property {number} code
 * @property {string} stdout
 * @property {string} stderr
 * @typedef {(request: ExecRequest) => Promise<ExecResult>} Exec
 */

/** 默认 exec：execFile，超时与错误都归一成结果对象。 */
const realExec =
  /** @type {Exec} */
  (async (request) => {
    return await new Promise((resolve) => {
      execFile(request.file, request.args, { timeout: HDI_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : (error ? String(error.message ?? error) : ''),
        })
      })
    })
  })

// ---- ram:// 镜像清点 ----

/**
 * @typedef {object} RamDisk
 * @property {string} imagePath 例如 'ram://4096000'
 * @property {number} sectors 512 字节扇区数
 * @property {number} sizeMb 容量（MB）
 * @property {string} wholeDevice 整盘设备，如 '/dev/disk6'
 * @property {string} volumeDevice 卷设备，如 '/dev/disk7s1'；没有则为 ''
 * @property {string} mountPoint 挂载点；没有则为 ''
 * @property {string} name 卷名（挂载点 basename）；没有则为 ''
 * @property {boolean} mounted
 */

/**
 * 从 hdiutil info 的 plist 文本里抽出所有 ram:// 镜像。
 * @param {string | null} plistText
 * @returns {RamDisk[]}
 */
export function parseRamDisks(plistText) {
  const doc = parsePlist(plistText)
  if (doc === null) return []
  const images = Array.isArray(doc.images) ? /** @type {unknown[]} */ (doc.images) : []
  const out = []
  for (const image of images) {
    if (image === null || typeof image !== 'object') continue
    const imagePath = /** @type {{ 'image-path'?: unknown }} */ (image)['image-path']
    if (typeof imagePath !== 'string' || !imagePath.startsWith('ram://')) continue
    const sectorsMatch = /^ram:\/\/(\d+)$/.exec(imagePath)
    const sectors = sectorsMatch !== null ? Number.parseInt(sectorsMatch[1], 10) : 0
    const wholeDevice = firstEntityDevice(image, false)
    const volumeDevice = firstEntityDevice(image, true)
    const mountPoint = firstEntityMount(image)
    out.push({
      imagePath,
      sectors,
      sizeMb: Math.round((sectors * 512) / (1024 * 1024)),
      wholeDevice,
      volumeDevice,
      mountPoint,
      name: mountPoint === '' ? '' : basenameOf(mountPoint),
      mounted: mountPoint !== '',
    })
  }
  return out
}

/** system-entities 里第一个匹配的 dev-entry。 */
function firstEntityDevice(image, anyPartition) {
  const entities = /** @type {{ systemEntities?: unknown } & Record<string, unknown>} */ (image)
  const list = Array.isArray(entities['system-entities']) ? /** @type {unknown[]} */ (entities['system-entities']) : []
  for (const entity of list) {
    if (entity === null || typeof entity !== 'object') continue
    const dev = /** @type {{ 'dev-entry'?: unknown }} */ (entity)['dev-entry']
    if (typeof dev !== 'string' || !dev.startsWith('/dev/disk')) continue
    if (!anyPartition && !/s\d+$/.test(dev)) return dev
    if (anyPartition && /s\d+$/.test(dev)) return dev
  }
  return ''
}

/** system-entities 里第一个带 mount-point 的挂载点。 */
function firstEntityMount(image) {
  const entities = /** @type {Record<string, unknown>} */ (image)
  const list = Array.isArray(entities['system-entities']) ? /** @type {unknown[]} */ (entities['system-entities']) : []
  for (const entity of list) {
    if (entity === null || typeof entity !== 'object') continue
    const point = /** @type {{ 'mount-point'?: unknown }} */ (entity)['mount-point']
    if (typeof point === 'string' && point !== '') return point
  }
  return ''
}

function basenameOf(path) {
  const cut = path.lastIndexOf('/')
  return cut >= 0 ? path.slice(cut + 1) : path
}

// ---- 归属判定 ----

/**
 * 解析守护 conf 里 `VOL_SIZE=…` 的值，口径与 tmpguard.sh 的 vol_size_mb 一致：
 * GB 按 1000MB，裸数字按 MB。读不出时返回 null。
 * @param {string} raw
 */
export function parseVolumeSize(raw) {
  if (typeof raw !== 'string') return null
  const match = /^\s*"?([0-9.]+)\s*([A-Za-z]*)"?/.exec(raw)
  if (match === null) return null
  const number = Number.parseFloat(match[1])
  if (!Number.isFinite(number) || number <= 0) return null
  const unit = match[2].toUpperCase()
  if (unit === 'GB' || unit === 'G') return Math.round(number * 1000)
  if (unit === 'MB' || unit === 'M' || unit === '') return Math.round(number)
  return null
}

/**
 * 从守护 conf 文本里读 VOL_NAME 与 VOL_SIZE。
 * @param {string} confText
 * @returns {{ volName: string, volSize: string }}
 */
function readConf(confText) {
  let volName = ''
  let volSize = ''
  for (const line of confText.split('\n')) {
    const name = /^\s*VOL_NAME\s*=\s*(.*)$/.exec(line)
    if (name !== null) volName = name[1].trim().replace(/^"|"$/g, '')
    const size = /^\s*VOL_SIZE\s*=\s*(.*)$/.exec(line)
    if (size !== null) volSize = size[1].trim().replace(/^"|"$/g, '')
  }
  return { volName, volSize }
}

/**
 * 本插件"认得"的卷名集合：配置的挂载点 basename + conf 里的 VOL_NAME（小写比较）。
 * @param {{ mount?: string, confText?: string }} options
 */
export function resolveVolumeNames({ mount = '', confText = '' } = {}) {
  const base = mount === '' ? '' : basenameOf(mount)
  const conf = readConf(confText)
  const names = new Set()
  if (base !== '') names.add(base.toLowerCase())
  if (conf.volName !== '') names.add(conf.volName.toLowerCase())
  return { base, names: [...names] }
}

/**
 * @typedef {object} RegistryEntry
 * @property {string} device 整盘或卷设备
 * @property {string} mount 记录时的挂载点（可能为空）
 * @property {number} sizeMb
 * @property {string} [createdAt]
 */

/** 注册表的内存形状。 */
export function parseRegistry(text) {
  if (typeof text !== 'string' || text === '') return { version: 1, disks: [] }
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return { version: 1, disks: [] }
  }
  if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.disks)) return { version: 1, disks: [] }
  const disks = []
  for (const entry of doc.disks) {
    if (entry === null || typeof entry !== 'object') continue
    const device = /** @type {{ device?: unknown }} */ (entry).device
    if (typeof device !== 'string' || !device.startsWith('/dev/disk')) continue
    disks.push({
      device,
      mount: typeof /** @type {{ mount?: unknown }} */ (entry).mount === 'string' ? /** @type {{ mount: string }} */ (entry).mount : '',
      sizeMb: Number(/** @type {{ sizeMb?: unknown }} */ (entry).sizeMb) || 0,
      createdAt: typeof /** @type {{ createdAt?: unknown }} */ (entry).createdAt === 'string' ? /** @type {{ createdAt: string }} */ (entry).createdAt : undefined,
    })
  }
  return { version: 1, disks: disks.slice(0, MEMDISK.registryCap) }
}

/**
 * 把一条记录并入注册表：同一设备合并（更新挂载点），否则追加；超出封顶就丢最旧的。
 * @param {{ version: number, disks: RegistryEntry[] }} registry
 * @param {RegistryEntry} entry
 */
export function mergeRegistry(registry, entry) {
  const disks = registry.disks.filter((old) => old.device !== entry.device)
  disks.push(entry)
  while (disks.length > MEMDISK.registryCap) disks.shift()
  return { version: 1, disks }
}

/** 读注册表；文件缺失或坏了都当空表。 */
export async function readRegistry(path) {
  if (typeof path !== 'string' || path === '') return { version: 1, disks: [] }
  try {
    return parseRegistry(await readFile(path, 'utf8'))
  } catch {
    return { version: 1, disks: [] }
  }
}

/** 写注册表（自动建父目录）。写不进去返回 false，不抛。 */
export async function writeRegistry(path, registry) {
  if (typeof path !== 'string' || path === '') return false
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(registry, null, 2) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 把清点到的 ram:// 卷分成"本插件管理的"与"别人的"。
 * 判据（命中任一即为管理）：
 *   * 挂载点 == 配置的挂载点；
 *   * 卷名在 resolveVolumeNames 认得的集合里；
 *   * 设备（整盘或卷）在注册表里 —— 插件亲手 attach 过的。
 *
 * @param {RamDisk[]} disks
 * @param {{ mount?: string, names?: string[], registry?: RegistryEntry[], prefix?: string }} options
 */
export function classifyRamDisks(disks, { mount = '', names = [], registry = [], prefix = MEMDISK.namePrefix } = {}) {
  const wanted = new Set(names.map((name) => String(name).toLowerCase()))
  const registered = new Set(registry.map((entry) => entry.device))
  const registeredMounts = new Set(registry.filter((entry) => entry.mount !== '').map((entry) => entry.mount))
  const managed = []
  const unmanaged = []
  for (const disk of disks) {
    const isConfiguredMount = disk.mounted && disk.mountPoint === mount
    const byName = disk.name !== '' && wanted.has(disk.name.toLowerCase())
    const byPrefix = nameHasPrefix(disk.name, prefix)
    const byRegistry = registered.has(disk.wholeDevice) || (disk.volumeDevice !== '' && registered.has(disk.volumeDevice))
      || (disk.mountPoint !== '' && registeredMounts.has(disk.mountPoint))
    const entry = {
      ...disk,
      isConfiguredMount,
      matchedByPrefix: byPrefix,
      createdByPlugin: byRegistry,
      managed: isConfiguredMount || byName || byPrefix || byRegistry,
    }
    if (entry.managed) managed.push(entry)
    else unmanaged.push(entry)
  }
  return { managed, unmanaged }
}

/**
 * 卷名是否符合本插件的前缀约定（大小写不敏感：APFS 默认不分大小写）。
 * @param {string} name
 * @param {string} [prefix]
 */
export function nameHasPrefix(name, prefix = MEMDISK.namePrefix) {
  if (typeof name !== 'string' || name === '') return false
  return name.toLowerCase().startsWith(prefix.toLowerCase())
}

// ---- 容量与卷名 ----

/**
 * 建卷允许的容量区间：上限是物理内存的一半与硬上限里更小的那个。
 * @param {{ exec?: Exec, confPath?: string, mount?: string }} [options]
 * @returns {Promise<{ minMb: number, maxMb: number, defaultMb: number }>}
 */
export async function memdiskLimits({ exec = realExec, confPath = '' } = {}) {
  let physicalBytes = 0
  try {
    const result = await exec({ file: 'sysctl', args: ['-n', 'hw.memsize'] })
    physicalBytes = Number.parseInt(result.stdout, 10) || 0
  } catch {
    physicalBytes = 0
  }
  const halfMb = physicalBytes > 0 ? Math.floor(physicalBytes / (2 * 1024 * 1024)) : MEMDISK.maxMb
  const maxMb = Math.max(MEMDISK.minMb, Math.min(MEMDISK.maxMb, halfMb))

  let defaultMb = MEMDISK.defaultMb
  if (typeof confPath === 'string' && confPath !== '') {
    try {
      const confText = await readFile(confPath, 'utf8')
      const sizeMb = parseVolumeSize(readConf(confText).volSize)
      if (sizeMb !== null) defaultMb = Math.min(maxMb, Math.max(MEMDISK.minMb, sizeMb))
    } catch {
      /* conf 缺失用内置默认 */
    }
  }
  return { minMb: MEMDISK.minMb, maxMb, defaultMb }
}

/**
 * 把用户输入的容量夹到 [minMb, maxMb] 的整数 MB。
 * @param {unknown} raw
 * @param {{ minMb: number, maxMb: number }} limits
 */
export function normalizeSizeMb(raw, limits) {
  const number = Number(raw)
  if (!Number.isFinite(number) || number <= 0) {
    return { ok: false, error: 'bad-size', detail: `min ${limits.minMb}, max ${limits.maxMb}` }
  }
  const sizeMb = Math.round(number)
  if (sizeMb < limits.minMb || sizeMb > limits.maxMb) {
    return { ok: false, error: 'size-out-of-range', detail: `size must be ${limits.minMb}..${limits.maxMb} MB` }
  }
  return { ok: true, sizeMb }
}

/** 卷名允许的字符集与长度上限（APFS 卷名上限 64，这里留余量）。 */
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

/**
 * 给卷起个名字。**名字必须以 `DSHTmp` 开头**——这是重启后能被找回的约定，
 * 不合规的名字直接拒绝（返回空串），而不是悄悄加前缀把调用方的意图改掉。
 *
 * 与已挂载的卷冲突时加 `-2`、`-3` …；`DSHTmp` 与 `DSHTmp-2` 都仍然满足前缀。
 * @param {string} base
 * @param {string[]} takenNames 已挂载卷的名字列表
 * @param {string} [prefix]
 */
export function pickVolumeName(base, takenNames, prefix = MEMDISK.namePrefix) {
  const cleaned = typeof base === 'string' ? base.trim() : ''
  if (cleaned === '' || !VOLUME_NAME_RE.test(cleaned)) return ''
  if (!nameHasPrefix(cleaned, prefix)) return ''
  const taken = new Set(takenNames.map((name) => name.toLowerCase()))
  if (!taken.has(cleaned.toLowerCase())) return cleaned
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${cleaned}-${i}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return ''
}

/**
 * 说明一个卷名为什么不能用（空串 = 可以用）。错误文案要把前缀约定说出来，
 * 否则调用方只会看到"name not usable"，不知道规则是 `DSHTmp` 开头。
 * @param {string} name
 * @returns {string} 空串表示名字合规
 */
export function volumeNameProblem(name) {
  const cleaned = typeof name === 'string' ? name.trim() : ''
  if (cleaned === '') return `no volume name (expected one starting with ${MEMDISK.namePrefix})`
  if (!VOLUME_NAME_RE.test(cleaned)) {
    return `volume name must be letters/digits/._- (got ${cleaned})`
  }
  if (!nameHasPrefix(cleaned, MEMDISK.namePrefix)) {
    return `volume name must start with ${MEMDISK.namePrefix} (got ${cleaned}); the prefix is how a restart finds existing RAM disks`
  }
  return ''
}

/**
 * 从当前 ram:// 卷里挑一块"可以接过去用"的：只考虑已挂载、且卷名符合前缀约定的。
 *
 * 优先级：配置的挂载点 → 名字正好是 `DSHTmp` → 其余按名字排序取第一个。
 * 这样重启后即使挂载点变了（例如冲突落到 `DSHTmp-2`），也还能接上。
 *
 * @param {RamDisk[]} disks
 * @param {{ mount?: string, prefix?: string }} [options]
 * @returns {RamDisk | null}
 */
export function findAdoptableMount(disks, { mount = '', prefix = MEMDISK.namePrefix } = {}) {
  const candidates = disks.filter((disk) => disk.mounted && nameHasPrefix(disk.name, prefix))
  if (candidates.length === 0) return null
  const exact = candidates.find((disk) => disk.mountPoint === mount)
  if (exact !== undefined) return exact
  const canonical = candidates.find((disk) => disk.name.toLowerCase() === prefix.toLowerCase())
  if (canonical !== undefined) return canonical
  return [...candidates].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))[0]
}

// ---- 创建 ----

/**
 * @typedef {object} CreateOptions
 * @property {number} sizeMb 容量（MB），须已在调用方夹过
 * @property {string} [mount] 配置的挂载点；决定默认卷名与兜底挂载点
 * @property {string} [name] 自定义卷名；留空用挂载点 basename
 * @property {string} [registryPath] 注册表路径；空串表示不记录
 * @property {Exec} [exec]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {{ minMb: number, maxMb: number }} [limits]
 */

/**
 * 建一块 RAM disk：`hdiutil attach -nomount ram://N` → `diskutil eraseDisk APFS <name> <dev>`。
 * 成功后轮询 hdiutil info 确认卷挂上，并写注册表。失败时尽力把刚建的卷 detach 掉。
 *
 * @param {CreateOptions} options
 * @returns {Promise<{ ok: true, name: string, mountPoint: string, device: string, sizeMb: number, sectors: number, mounted: boolean, recorded: boolean, error: null, detail: string }
 *   | { ok: false, error: string, detail: string }>}
 */
export async function createMemdisk(options) {
  const { exec = realExec, sleep = defaultSleep } = options
  const limits = options.limits ?? { minMb: MEMDISK.minMb, maxMb: MEMDISK.maxMb }
  const normalized = normalizeSizeMb(options.sizeMb, limits)
  if (!normalized.ok) return { ok: false, error: normalized.error, detail: normalized.detail }

  // 0. 卷名先验证，再动任何命令：名字不合约定时不该先建出一块盘来
  const explicit = options.name !== undefined && options.name !== '' ? String(options.name).trim() : ''
  const baseName = explicit !== '' ? explicit : basenameOf(options.mount ?? '')
  const baseProblem = volumeNameProblem(baseName)
  if (baseProblem !== '') {
    return { ok: false, error: 'bad-name', detail: baseProblem, name: '' }
  }
  // 1. 看当前有哪些已挂载的卷，决定后缀（DSHTmp → DSHTmp-2 …）
  let takenNames = []
  try {
    const info = await exec({ file: 'hdiutil', args: ['info', '-plist'] })
    takenNames = parseRamDisks(info.stdout).filter((disk) => disk.mounted).map((disk) => disk.name)
  } catch {
    takenNames = []
  }
  const name = pickVolumeName(baseName, takenNames)
  if (name === '') {
    return { ok: false, error: 'bad-name', detail: `no free volume name derived from ${baseName}`, name: '' }
  }

  const sectors = normalized.sizeMb * 2048 // 1 MB = 2048 × 512B 扇区
  const attach = await attachRamDisk(exec, sectors)
  if (attach.device === null) {
    return { ok: false, error: 'attach-failed', detail: attach.detail }
  }
  const wholeDevice = attach.device
  const diskutilArgs = ['eraseDisk', 'APFS', name, wholeDevice]
  const erase = await exec({ file: 'diskutil', args: diskutilArgs })
  if (erase.code !== 0) {
    await exec({ file: 'hdiutil', args: ['detach', wholeDevice] }) // 不留孤儿
    return { ok: false, error: 'erase-failed', detail: trimDetail(erase.stderr || `diskutil eraseDisk exited ${erase.code}`) }
  }

  // 3. 轮询确认挂载点（diskutil eraseDisk 会挂到 /Volumes/<name>）
  let mountPoint = ''
  let mounted = false
  for (let attempt = 0; attempt < MEMDISK.mountRetries; attempt += 1) {
    if (attempt > 0) await sleep(MEMDISK.mountRetryDelayMs)
    let disks
    try {
      const info = await exec({ file: 'hdiutil', args: ['info', '-plist'] })
      disks = parseRamDisks(info.stdout)
    } catch {
      disks = []
    }
    const hit = disks.find((disk) => disk.wholeDevice === wholeDevice && disk.mounted)
    if (hit !== undefined) {
      mountPoint = hit.mountPoint
      mounted = true
      break
    }
  }
  if (mountPoint === '') mountPoint = `/Volumes/${name}` // diskutil 的自动挂载点兜底

  // 4. 记注册表：配置页下次靠它认出这块盘是插件建的
  let recorded = false
  if (options.registryPath !== undefined && options.registryPath !== '') {
    const registry = mergeRegistry(await readRegistry(options.registryPath), {
      device: wholeDevice,
      mount: mountPoint,
      sizeMb: normalized.sizeMb,
      createdAt: new Date().toISOString(),
    })
    recorded = await writeRegistry(options.registryPath, registry)
  }

  return {
    ok: true,
    name,
    mountPoint,
    device: wholeDevice,
    sizeMb: normalized.sizeMb,
    sectors,
    mounted,
    recorded,
    diskutilArgs,
    error: null,
    detail: mounted ? '' : 'volume created but not mounted yet',
  }
}

/** attach -nomount 并解析出整盘设备；失败返回 `{ device: null, detail }`。 */
async function attachRamDisk(exec, sectors) {
  let result
  try {
    result = await exec({ file: 'hdiutil', args: ['attach', '-nomount', `ram://${sectors}`] })
  } catch (error) {
    return { device: null, detail: `hdiutil attach failed: ${String(error?.message ?? error)}` }
  }
  const detail = result.stderr !== '' ? trimDetail(result.stderr) : `hdiutil attach ram://${sectors} failed`
  if (result.code !== 0) return { device: null, detail }
  const line = result.stdout.split('\n').find((text) => text.includes('/dev/disk'))
  if (line === undefined) return { device: null, detail }
  return { device: line.trim().split(/\s+/)[0], detail: '' }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.() ?? undefined)
}

function trimDetail(text, max = 300) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

// ---- 清点（状态快照入口） ----

/**
 * 汇总一份内存盘快照，给 buildState 用。
 *
 * @param {{
 *   mount?: string,
 *   activeMount?: string,
 *   confPath?: string,
 *   registryPath?: string,
 *   exec?: Exec,
 *   usageOf?: (mount: string) => Promise<import('./usage.js').VolumeUsage>,
 *   platform?: () => string,
 * }} [options]
 *   `mount` 是配置里的挂载点，`activeMount` 是插件真正在用的（可能因为按前缀
 *   接回了别的卷而与配置不同）。
 */
export async function collectMemdisks(options = {}) {
  const { exec = realExec, platform: platformOf = platform, usageOf = undefined } = options
  const mount = typeof options.mount === 'string' ? options.mount : ''
  const empty = {
    supported: false,
    error: null,
    volumes: [],
    others: 0,
    configuredMount: mount,
    activeMount: typeof options.activeMount === 'string' ? options.activeMount : mount,
    adopted: false,
    configuredMounted: false,
    namePrefix: MEMDISK.namePrefix,
    limits: { minMb: MEMDISK.minMb, maxMb: MEMDISK.maxMb, defaultMb: MEMDISK.defaultMb },
    registryPath: typeof options.registryPath === 'string' ? options.registryPath : '',
  }
  let osName = 'darwin'
  try {
    osName = typeof platformOf === 'function' ? platformOf() : (platformOf ?? platform)
  } catch {
    osName = 'darwin'
  }
  if (osName !== 'darwin') return { ...empty, error: 'unsupported-platform' }

  // 守护 conf：卷名与默认容量
  let confText = ''
  if (typeof options.confPath === 'string' && options.confPath !== '') {
    try {
      confText = await readFile(options.confPath, 'utf8')
    } catch {
      confText = ''
    }
  }
  const limits = await memdiskLimits({ exec, confPath: options.confPath })
  const registryPath = typeof options.registryPath === 'string' ? options.registryPath : ''
  const registry = await readRegistry(registryPath)

  let disks
  try {
    const info = await exec({ file: 'hdiutil', args: ['info', '-plist'] })
    const parsed = parsePlist(info.stdout)
    if (parsed === null) throw new Error('not a plist')
    disks = parseRamDisks(info.stdout)
  } catch {
    return {
      ...empty,
      supported: true,
      error: 'hdiutil-unavailable',
      limits,
    }
  }

  const { base, names } = resolveVolumeNames({ mount, confText })
  const { managed, unmanaged } = classifyRamDisks(disks, { mount, names, registry: registry.disks })
  // 插件实际在用的挂载点；若与配置不同，说明是靠 DSHTmp* 前缀把已有的卷接回来的。
  const activeMount = typeof options.activeMount === 'string' && options.activeMount !== ''
    ? options.activeMount
    : mount
  const adoptable = findAdoptableMount(managed, { mount, prefix: MEMDISK.namePrefix })

  // 用量：只量本插件管理的、且挂着的卷（usage 是只读的，失败给零值）
  const readUsage = usageOf ?? ((/** @type {string} */ m) => import('./usage.js').then((mod) => mod.readVolumeUsage(m)))
  const volumes = await Promise.all(managed.map(async (disk) => {
    if (!disk.mounted) return { ...disk, totalMb: disk.sizeMb, usedMb: 0, freeMb: disk.sizeMb, pct: 0, usage: null }
    let usage = null
    try {
      usage = await readUsage(disk.mountPoint)
    } catch {
      usage = null
    }
    if (usage === null || usage.mounted !== true) {
      return { ...disk, totalMb: disk.sizeMb, usedMb: 0, freeMb: disk.sizeMb, pct: 0, usage: null }
    }
    return { ...disk, totalMb: usage.totalMb, usedMb: usage.usedMb, freeMb: usage.freeMb, pct: usage.pct, usage }
  }))

  const configuredDisk = managed.find((disk) => disk.isConfiguredMount) ?? null
  const activeDisk = volumes.find((disk) => disk.mounted && disk.mountPoint === activeMount) ?? null
  return {
    supported: true,
    error: null,
    volumes,
    others: unmanaged.length,
    configuredMount: mount,
    activeMount,
    adopted: activeMount !== mount && activeDisk !== null,
    adoptableMount: adoptable === null ? '' : adoptable.mountPoint,
    configuredMounted: configuredDisk !== null,
    activeMounted: activeDisk !== null,
    namePrefix: MEMDISK.namePrefix,
    limits,
    registryPath,
  }
}

/**
 * 插件激活时的挂载点解析（同步版，因为要赶在重定向 TMPDIR 之前定下来）。
 *
 * 顺序：
 *   1. 配置的挂载点就是一个已挂载的目录 → 直接用它；
 *   2. 否则扫 `hdiutil info`，找一块卷名以 `DSHTmp` 开头、已挂载的 ram:// 卷，
 *      把它的挂载点接过来用（这就是"重启后靠约定找回"）；
 *   3. 都没有 → 返回配置值，交给守护脚本去建。
 *
 * 全程不抛：读不到 `hdiutil` 就退回配置值。
 *
 * @param {{ mount: string, execFileSync?: Function, existsSync?: Function, statSync?: Function, prefix?: string }} options
 * @returns {{ mount: string, source: 'configured' | 'adopted' | 'none', name: string, volume: RamDisk | null }}
 */
export function resolveStartupMount({
  mount,
  execFileSync: run = execFileSync,
  existsSync: exists = existsSync,
  statSync: stat = statSync,
  prefix = MEMDISK.namePrefix,
} = {}) {
  const configured = typeof mount === 'string' ? mount : ''
  const fallback = { mount: configured, source: 'none', name: '', volume: null }
  if (configured !== '') {
    try {
      if (exists(configured) && stat(configured).isDirectory()) {
        return { mount: configured, source: 'configured', name: basenameOf(configured), volume: null }
      }
    } catch {
      /* 读不了就继续往下找 */
    }
  }
  let stdout = ''
  try {
    stdout = String(run('hdiutil', ['info', '-plist'], { encoding: 'utf8', timeout: 10_000 }) ?? '')
  } catch {
    return fallback
  }
  const disks = parseRamDisks(stdout)
  const adoptable = findAdoptableMount(disks, { mount: configured, prefix })
  if (adoptable === null) return fallback
  return {
    mount: adoptable.mountPoint,
    source: 'adopted',
    name: adoptable.name,
    volume: adoptable,
  }
}
