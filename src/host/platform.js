/**
 * 运行环境探测：决定内存盘用哪套工具，是"自动选择"的唯一入口。
 *
 * 设计原则：
 *   * 探测是**纯函数**：platform 与"工具是否存在"都从注入的 env 读，测试不碰真机；
 *   * 平台 id 用 process.platform 的原值（darwin / linux / win32 之外一律 unknown），
 *     对外的常量值故意与之一致，便于调试；
 *   * "平台对"只是必要条件，"工具在"才是充分条件。macOS 缺 hdiutil、Linux 缺
 *     mount、Windows 没装 ImDisk 时统一报 supported=false + 人话原因，交给上层
 *     安静降级，绝不抛异常、绝不阻塞状态接口。
 *
 * 三个驱动各自实现 create / list / usage；memdisk.js 只按这里的探测结果分发，
 * 不再把 `hdiutil` 写死在生命周期里。
 */

import { accessSync, constants } from 'node:fs'

/** 稳定的平台 id；值与 process.platform 一致，便于调试。 */
export const PLATFORM = Object.freeze({
  mac: 'darwin',
  linux: 'linux',
  windows: 'win32',
  unknown: 'unknown',
})

function platformName() {
  try {
    return typeof process !== 'undefined' && typeof process.platform === 'string' ? process.platform : ''
  } catch {
    return ''
  }
}

function joinPath(a, b) {
  return a.endsWith('/') || a.endsWith('\\') ? a + b : a + '/' + b
}

/**
 * 默认环境：真机上从 process.platform 与 PATH 探测。
 * `hasCommand` 只查 PATH 里的可执行文件、不 exec 命令，探测快且无副作用；
 * 真正执行时由各驱动的 exec 报错兜底。
 */
export const defaultEnvironment = Object.freeze({
  platform: platformName() || PLATFORM.unknown,
  hasCommand(name) {
    try {
      const paths = String(process.env.PATH ?? '').split(platformName() === 'win32' ? ';' : ':')
      const exts = platformName() === 'win32'
        ? String(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
        : ['']
      for (const dir of paths) {
        if (dir === '') continue
        for (const ext of exts) {
          try {
            accessSync(joinPath(dir, name + ext), constants.X_OK)
            return true
          } catch {
            /* 继续找 */
          }
        }
      }
    } catch {
      /* 探测失败当"找不到"，交给 supported=false 降级 */
    }
    return false
  },
  exists(path) {
    try {
      accessSync(path)
      return true
    } catch {
      return false
    }
  },
})

/**
 * 探测平台与工具可用性。
 * @param {{ platform?: string, hasCommand?: (name: string) => boolean, exists?: (path: string) => boolean }} [environment]
 * @param {{ platform?: string }} [override] 可选的平台覆盖（用于测试注入）
 * @returns {{ platform: string, supported: boolean, reason: string, driverId: string }}
 */
export function detectMemdiskPlatform(environment = defaultEnvironment, override = {}) {
  // override 给了 platform 时，整体替代 environment（用于注入一个完整的假环境）。
  const env = typeof override?.platform === 'string' ? override : environment
  let raw = ''
  try {
    raw = typeof env?.platform === 'string' ? env.platform : ''
  } catch {
    raw = ''
  }
  const has = (name) => {
    try {
      return typeof env?.hasCommand === 'function' && env.hasCommand(name) === true
    } catch {
      return false
    }
  }
  const exists = (path) => {
    try {
      return typeof env?.exists === 'function' && env.exists(path) === true
    } catch {
      return false
    }
  }

  if (raw === PLATFORM.mac) {
    const missing = ['hdiutil', 'diskutil'].filter((name) => !has(name))
    return {
      platform: PLATFORM.mac,
      supported: missing.length === 0,
      reason: missing.length === 0 ? '' : `missing required tool(s): ${missing.join(', ')}`,
      driverId: 'darwin',
    }
  }
  if (raw === PLATFORM.linux) {
    const missing = ['mount', 'umount'].filter((name) => !has(name))
    // findmnt 是增强项，缺了用 /proc/mounts 兜底；两者都没有时清点会返回空表，
    // 但不影响"平台可用"——statfs 仍能量已挂载的卷。这里只报提示，不判不可用。
    const note = !has('findmnt') && !exists('/proc/mounts')
      ? 'no findmnt and no /proc/mounts available; listing may be empty'
      : ''
    return {
      platform: PLATFORM.linux,
      supported: missing.length === 0,
      reason: missing.length > 0 ? `missing required tool(s): ${missing.join(', ')}` : note,
      driverId: 'linux',
    }
  }
  if (raw === PLATFORM.windows) {
    const ok = has('imdisk') || has('imdisk.exe')
    return {
      platform: PLATFORM.windows,
      supported: ok,
      reason: ok ? '' : 'ImDisk Virtual Disk Driver not found (install imdisk to manage RAM disks)',
      driverId: 'win32',
    }
  }
  return {
    platform: PLATFORM.unknown,
    supported: false,
    reason: `unsupported platform: ${raw === '' ? '(unknown)' : raw}`,
    driverId: '',
  }
}

// 驱动模块都是纯 JS、无顶层 IO，静态导入即可；resolveDriver 保持同步纯函数。
import * as darwinDriver from './drivers/darwin.js'
import * as linuxDriver from './drivers/linux.js'
import * as win32Driver from './drivers/win32.js'

const DRIVERS = Object.freeze({
  darwin: darwinDriver,
  linux: linuxDriver,
  win32: win32Driver,
})

/**
 * 按平台 id 取驱动对象。
 * @param {string} platformId PLATFORM 里的一个值
 * @returns {object | null}
 */
export function resolveDriver(platformId) {
  return DRIVERS[platformId] ?? null
}

/**
 * 驱动声明的能力，给配置页/测试用。每个驱动都要实现这四项。
 * @param {object | null} driver
 */
export function driverCapabilities(driver) {
  const empty = { create: false, list: false, detect: false, usage: false }
  if (!driver || typeof driver !== 'object') return empty
  return {
    create: typeof driver.create === 'function',
    list: typeof driver.list === 'function',
    detect: typeof driver.detect === 'function',
    usage: typeof driver.usage === 'function',
  }
}
