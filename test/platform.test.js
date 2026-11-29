/**
 * 平台探测与驱动选择：运行环境自动决定用哪套 memdisk 工具。
 *
 * 探测是纯函数：给一个 fake environment（platform + 可用的可执行文件 +
 * /proc 之类的存在性），返回解析后的平台 id 与那一套工具是否可用。这里只测
 * 判定逻辑，不碰真实系统，也不建真卷。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PLATFORM,
  detectMemdiskPlatform,
  resolveDriver,
  driverCapabilities,
} from '../src/host/platform.js'

/** 造一个 fake environment：`platform` + `has(file)` 判定工具在不在。 */
function env(platform, available = []) {
  const set = new Set(available)
  return {
    platform,
    hasCommand: (name) => set.has(name),
    exists: (path) => set.has(path),
  }
}

const MAC = env('darwin', ['hdiutil', 'diskutil'])
const LINUX = env('linux', ['mount', 'umount', 'findmnt'])
const WIN = env('win32', ['imdisk'])

test('detectMemdiskPlatform：darwin 有 hdiutil/diskutil 时选中 macOS 驱动', () => {
  const info = detectMemdiskPlatform(MAC)
  assert.equal(info.platform, PLATFORM.mac)
  assert.equal(info.supported, true)
  assert.equal(info.reason, '')
})

test('detectMemdiskPlatform：darwin 缺工具时给出明确原因而不是崩', () => {
  const info = detectMemdiskPlatform(env('darwin', []))
  assert.equal(info.platform, PLATFORM.mac)
  assert.equal(info.supported, false)
  assert.match(info.reason, /hdiutil|diskutil/)
})

test('detectMemdiskPlatform：linux 用 tmpfs，检查 mount/umount（findmnt 可选）', () => {
  const info = detectMemdiskPlatform(LINUX)
  assert.equal(info.platform, PLATFORM.linux)
  assert.equal(info.supported, true)
  // 没有 findmnt 也能用 /proc/mounts 兜底
  const minimal = detectMemdiskPlatform(env('linux', ['mount', 'umount']))
  assert.equal(minimal.supported, true)
})

test('detectMemdiskPlatform：linux 缺 mount/umount 时降级', () => {
  const info = detectMemdiskPlatform(env('linux', ['findmnt']))
  assert.equal(info.platform, PLATFORM.linux)
  assert.equal(info.supported, false)
  assert.match(info.reason, /mount|umount/)
})

test('detectMemdiskPlatform：win32 有 imdisk 时选中 Windows 驱动', () => {
  const info = detectMemdiskPlatform(WIN)
  assert.equal(info.platform, PLATFORM.windows)
  assert.equal(info.supported, true)
})

test('detectMemdiskPlatform：win32 没有 imdisk 时降级并说明需要装驱动', () => {
  const info = detectMemdiskPlatform(env('win32', []))
  assert.equal(info.platform, PLATFORM.windows)
  assert.equal(info.supported, false)
  assert.match(info.reason, /imdisk/i)
})

test('detectMemdiskPlatform：未知平台给 unsupported，不抛', () => {
  const info = detectMemdiskPlatform(env('freebsd', ['mount']))
  assert.equal(info.platform, PLATFORM.unknown)
  assert.equal(info.supported, false)
  assert.match(info.reason, /unsupported/)
})

test('detectMemdiskPlatform：environment 不完整时返回 unknown 而不是抛', () => {
  const info = detectMemdiskPlatform({})
  assert.equal(info.platform, PLATFORM.unknown)
  assert.equal(info.supported, false)
})

test('detectMemdiskPlatform：native platform 参数覆盖 environment', () => {
  const info = detectMemdiskPlatform({ platform: 'darwin', hasCommand: () => false }, { platform: 'linux', hasCommand: (n) => n === 'mount' || n === 'umount', exists: () => false })
  assert.equal(info.platform, PLATFORM.linux)
  assert.equal(info.supported, true)
})

test('resolveDriver：为每个平台返回对应驱动；未知返回 null', () => {
  assert.equal(resolveDriver(PLATFORM.mac)?.id, 'darwin')
  assert.equal(resolveDriver(PLATFORM.linux)?.id, 'linux')
  assert.equal(resolveDriver(PLATFORM.windows)?.id, 'win32')
  assert.equal(resolveDriver(PLATFORM.unknown), null)
})

test('driverCapabilities：每个驱动都声明 create/list/detect/usage', () => {
  for (const id of [PLATFORM.mac, PLATFORM.linux, PLATFORM.windows]) {
    const caps = driverCapabilities(resolveDriver(id))
    for (const key of ['create', 'list', 'detect', 'usage']) {
      assert.equal(typeof caps[key], 'boolean', `${id} 驱动应声明 ${key}`)
    }
  }
})
