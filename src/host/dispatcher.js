/**
 * memdisk 自动选择层：给引擎一个与平台无关的入口。
 *
 * 引擎和启动路径只跟这里打交道，不再关心当前是 macOS / Linux / Windows；
 * 探测失败或平台不支持时统一给空表 + 错误码，安静降级，绝不抛异常。
 *
 * 形状刻意沿用 memdisk.js 的 collectMemdisks / createMemdisk 返回值：
 *   collect → { supported, error, volumes, others, limits, namePrefix, ... }
 *   create  → { ok, name, mountPoint, sizeMb, device, error, detail, ... }
 * 这样 engine.js 的 buildState/createVolume 几乎不用改。
 */

import {
  PLATFORM,
  detectMemdiskPlatform,
  resolveDriver,
  defaultEnvironment,
} from './platform.js'

/** 探测失败时给引擎的兜底容量（与 contract.js 的默认一致）。 */
const FALLBACK_LIMITS = Object.freeze({ minMb: 64, maxMb: 16 * 1024, defaultMb: 2000 })

/**
 * 造一个 dispatcher。
 * @param {{
 *   environment?: object,
 *   exec?: Function,
 *   uid?: number,
 *   platformOverride?: string,
 *   drivers?: Record<string, object>,
 *   darwinCollect?: Function,
 *   darwinCreate?: Function,
 *   darwinLimits?: Function,
 * }} [options]
 *   environment 用于注入平台探测的假环境；exec 注入 fake exec；drivers 可整块替换
 *   某平台驱动（测试用）。darwin* 是直接引用 memdisk.js 的函数，避免循环依赖。
 */
export function createDispatcher(options = {}) {
  const environment = options.environment ?? defaultEnvironment
  const exec = options.exec
  const detection = detectMemdiskPlatform(environment, options.platformOverride ? { platform: options.platformOverride } : {})
  const platform = detection.platform
  const driver = resolveDriver(platform)

  /** darwin 的清点/创建继续用 memdisk.js 久经测试的实现。 */
  const darwinCollect = options.darwinCollect
  const darwinCreate = options.darwinCreate
  const darwinLimits = options.darwinLimits

  function emptyState(mount, error) {
    return {
      supported: false,
      error,
      volumes: [],
      others: 0,
      configuredMount: mount,
      activeMount: mount,
      adopted: false,
      configuredMounted: false,
      namePrefix: 'DSHTmp',
      limits: FALLBACK_LIMITS,
      registryPath: '',
      platform,
      reason: detection.reason,
    }
  }

  /**
   * 清点：macOS 走 memdisk.js，其它平台走各自驱动的 list/limits/usage。
   * @param {{ mount?: string, activeMount?: string, confPath?: string,
   *   registryPath?: string, usageOf?: Function, platform?: string }} [opts]
   */
  async function collect(opts = {}) {
    const mount = typeof opts.mount === 'string' ? opts.mount : ''
    const activeMount = typeof opts.activeMount === 'string' && opts.activeMount !== '' ? opts.activeMount : mount
    if (!driver || !detection.supported) {
      return emptyState(mount, platform === PLATFORM.unknown ? 'unsupported-platform' : detection.reason)
    }

    if (platform === PLATFORM.mac) {
      if (typeof darwinCollect !== 'function') {
        return emptyState(mount, 'darwin-collect-not-injected')
      }
      const state = await darwinCollect({
        ...opts,
        platform: PLATFORM.mac,
        exec: exec ?? opts.exec,
      })
      return { ...state, platform }
    }

    // Linux / Windows：限制在驱动里算（MemTotal / os.totalmem），
    // 清点用驱动的 list()，用量用注入的 usageOf 或驱动的 usage()。
    let limits = FALLBACK_LIMITS
    try {
      const fn = options.drivers?.[platform]?.limits ?? driver.limits
      limits = await fn({
        exec,
        ...(platform === PLATFORM.linux ? { procPath: '/proc/meminfo' } : {}),
      })
    } catch {
      limits = FALLBACK_LIMITS
    }

    let raw = []
    try {
      const fn = options.drivers?.[platform]?.list ?? driver.list
      const listed = await fn({ exec, prefix: 'DSHTmp' })
      raw = Array.isArray(listed) ? listed : (Array.isArray(listed?.volumes) ? listed.volumes : [])
    } catch {
      raw = []
    }

    const readUsage = typeof opts.usageOf === 'function'
      ? opts.usageOf
      : (mountPoint) => driver.usage(mountPoint, { exec })
    const volumes = await Promise.all(raw.map(async (disk) => {
      const mountPoint = disk.mountPoint ?? disk.drive ?? ''
      let usage = null
      try {
        usage = await readUsage(mountPoint)
      } catch {
        usage = null
      }
      const base = {
        ...disk,
        sizeMb: disk.sizeMb ?? 0,
        totalMb: usage?.totalMb ?? disk.sizeMb ?? 0,
        usedMb: usage?.usedMb ?? 0,
        freeMb: usage?.freeMb ?? disk.sizeMb ?? 0,
        pct: usage?.pct ?? 0,
        usage: usage && usage.mounted ? usage : null,
      }
      return base
    }))

    const managed = volumes.filter((disk) => disk.managed !== false)
    const others = volumes.length - managed.length
    const activeDisk = managed.find((disk) => disk.mountPoint === activeMount) ?? null
    return {
      supported: true,
      error: null,
      volumes: managed,
      others,
      configuredMount: mount,
      activeMount,
      adopted: false,
      configuredMounted: managed.some((disk) => disk.mountPoint === mount),
      activeMounted: activeDisk !== null,
      namePrefix: 'DSHTmp',
      limits,
      registryPath: typeof opts.registryPath === 'string' ? opts.registryPath : '',
      platform,
      reason: detection.reason,
    }
  }

  /**
   * 创建：按平台分发；macOS 的 limits 沿用 memdisk.js 的 memdiskLimits。
   * @param {{ sizeMb: number, mount?: string, name?: string,
   *   limits?: object, registryPath?: string }} [opts]
   */
  async function create(opts = {}) {
    if (!driver || !detection.supported) {
      return {
        ok: false,
        error: platform === PLATFORM.unknown ? 'unsupported-platform' : detection.reason,
        detail: detection.reason,
      }
    }
    if (platform === PLATFORM.mac) {
      if (typeof darwinCreate !== 'function') {
        return { ok: false, error: 'darwin-create-not-injected', detail: 'macOS create function not injected' }
      }
      let limits = opts.limits
      if (!limits && typeof darwinLimits === 'function' && exec) {
        try {
          limits = await darwinLimits({ exec, confPath: opts.confPath ?? '' })
        } catch {
          limits = undefined
        }
      }
      return darwinCreate({ ...opts, exec: exec ?? opts.exec, limits })
    }
    const fn = options.drivers?.[platform]?.create ?? driver.create
    const result = await fn({ ...opts, exec, uid: options.uid, prefix: 'DSHTmp' })
    return { ...result, platform }
  }

  /** 启动时的挂载点解析：只 macOS 有"按前缀接回"的历史逻辑；其它平台直接用配置值。 */
  function resolveStartupMount({ mount } = {}) {
    const configured = typeof mount === 'string' ? mount : ''
    return { mount: configured, source: 'none', name: '', volume: null, platform }
  }

  return {
    platform,
    supported: detection.supported,
    reason: detection.reason,
    collect,
    create,
    resolveStartupMount,
    detection,
  }
}
