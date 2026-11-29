/**
 * macOS 驱动适配器：把 memdisk.js 里现成的 hdiutil/diskutil 逻辑包成
 * 与其它平台一致的驱动形状（id / detect / limits / list / usage / create / remove）。
 *
 * 真正的实现仍在 memdisk.js（几千行测试都针对它），这里只做转发，避免把已经
 * 稳定的 macOS 链路搬来搬去引入回归。平台探测统一走 platform.js，本模块只负责
 * "选中 macOS 之后怎么调"。
 */

import { realExec, trimDetail } from './exec.js'
import {
  MEMDISK,
  parseRamDisks,
  collectMemdisks,
  createMemdisk,
  memdiskLimits,
} from '../memdisk.js'
import { readVolumeUsage } from '../usage.js'

export const id = 'darwin'
export const kind = 'hdiutil'

/** 探测：macOS 且 hdiutil/diskutil 都在。 */
export async function detect({ exec = realExec, environment } = {}) {
  let info
  if (environment) {
    // 测试可注入探测结果；生产走默认环境。
    const { detectMemdiskPlatform } = await import('../platform.js')
    info = detectMemdiskPlatform(environment)
  } else {
    const { detectMemdiskPlatform, defaultEnvironment } = await import('../platform.js')
    info = detectMemdiskPlatform(defaultEnvironment)
  }
  return { ok: info.platform === id && info.supported, reason: info.reason, needsRoot: false }
}

/** 容量上限：沿用 memdiskLimits 的 sysctl hw.memsize / 2 逻辑。 */
export async function limits({ exec = realExec, confPath = '' } = {}) {
  return memdiskLimits({ exec, confPath })
}

/**
 * 清点：复用 collectMemdisks 的 darwin 分支，返回它的 volumes 数组。
 * @param {{ exec?: Function, mount?: string, confPath?: string, registryPath?: string,
 *   activeMount?: string, usageOf?: Function }} [options]
 */
export async function list(options = {}) {
  const state = await collectMemdisks({ ...options, platform: id })
  return {
    volumes: Array.isArray(state.volumes) ? state.volumes : [],
    others: Number(state.others) || 0,
    limits: state.limits,
    supported: state.supported !== false,
    error: state.error,
  }
}

/** 用量：statfs，与其它平台同口径。 */
export async function usage(mount) {
  return readVolumeUsage(mount)
}

/** 建盘：直接转发给 memdisk.js 里久经测试的 createMemdisk。 */
export async function create(options = {}) {
  const result = await createMemdisk(options)
  // 统一错误 detail：驱动层不抛，失败也返回结果对象。
  if (result && result.ok === false && typeof result.detail !== 'string') {
    return { ...result, detail: trimDetail(result.error ?? 'create failed') }
  }
  return result
}

/** 删除：macOS 走 hdiutil detach。 */
export async function remove({ device, exec = realExec } = {}) {
  if (typeof device !== 'string' || device === '') {
    return { ok: false, error: 'bad-device', detail: 'device is required' }
  }
  const result = await exec({ file: 'hdiutil', args: ['detach', device] }).catch((error) => ({
    code: 1,
    stderr: String(error?.message ?? error),
  }))
  return {
    ok: result.code === 0,
    error: result.code === 0 ? null : 'detach-failed',
    detail: result.code === 0 ? '' : trimDetail(result.stderr),
  }
}

export const driver = { id, kind, detect, limits, list, usage, create, remove }
export default driver
