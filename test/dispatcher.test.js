/**
 * dispatcher：按运行环境自动选择 memdisk 驱动，给引擎一个统一形状。
 *
 * 这些测试注入假 environment + 假 exec，验证三平台都能拿到状态/创建结果，
 * 且不支持的平台安静降级——不碰真机、不建真盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createDispatcher } from '../src/host/dispatcher.js'
import { PLATFORM } from '../src/host/platform.js'

/** 假 exec：按 file 分流；probe=false 让 detect 认为"可用"。 */
function fakeExec(overrides = {}) {
  const calls = []
  const exec = async (request) => {
    calls.push([request.file, ...(request.args ?? [])])
    if (request.file === 'cat' && request.args?.[0] === '/proc/meminfo') {
      return { code: 0, stdout: 'MemTotal:       16384000 kB\n', stderr: '' }
    }
    if (request.file === 'cat' && request.args?.[0] === '/proc/mounts') {
      return { code: 0, stdout: 'tmpfs /Volumes/DSHTmp tmpfs rw,size=524288k 0 0\n', stderr: '' }
    }
    if (request.file === 'mount') return { code: 0, stdout: '', stderr: '' }
    if (request.file === 'where') return { code: 0, stdout: 'C:\\imdisk.exe', stderr: '' }
    if (request.file === 'powershell') {
      const cmd = (request.args ?? []).join(' ')
      if (cmd.includes('Get-Volume')) return { code: 0, stdout: 'Z|DSHTmp', stderr: '' }
      return { code: 0, stdout: 'True', stderr: '' }
    }
    if (request.file === 'imdisk') return { code: 0, stdout: 'Device number 0\r\nDrive letter: Z:\r\nSize: 512MB\r\n', stderr: '' }
    if (request.file === 'hdiutil') return { code: 0, stdout: '', stderr: '' }
    if (request.file === 'sysctl') return { code: 0, stdout: '17179869184', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  exec.calls = calls
  return exec
}

function envFor(platform, extra = {}) {
  const available = extra.available ?? []
  const set = new Set(available)
  return {
    platform,
    hasCommand: (name) => set.has(name),
    exists: (path) => (extra.exists ?? []).includes(path),
  }
}

const usageOf = async (mount) => ({ mounted: true, mount, totalMb: 512, usedMb: 100, freeMb: 412, pct: 20 })

test('dispatcher：darwin 走 memdisk.js 的现有清点，保持 macOS 行为', async () => {
  const d = createDispatcher({
    environment: envFor(PLATFORM.mac, { available: ['hdiutil', 'diskutil'] }),
    exec: fakeExec(),
    darwinCollect: async () => ({ supported: true, error: null, volumes: [], others: 0, namePrefix: 'DSHTmp' }),
  })
  assert.equal(d.platform, PLATFORM.mac)
  const state = await d.collect({ mount: '/Volumes/DSHTmp', confPath: '', registryPath: '', usageOf, platform: 'darwin' })
  assert.equal(state.supported, true)
  assert.equal(state.namePrefix, 'DSHTmp')
})

test('dispatcher：linux 用 tmpfs 清点，映射成统一字段并量用量', async () => {
  const d = createDispatcher({
    environment: envFor(PLATFORM.linux, { available: ['mount', 'umount'], exists: ['/proc/meminfo'] }),
    exec: fakeExec(),
  })
  assert.equal(d.platform, PLATFORM.linux)
  const state = await d.collect({ mount: '/Volumes/DSHTmp', usageOf })
  assert.equal(state.supported, true)
  assert.equal(state.error, null)
  assert.equal(state.volumes.length, 1)
  assert.equal(state.volumes[0].name, 'DSHTmp')
  assert.equal(state.volumes[0].sizeMb, 512)
  assert.equal(state.volumes[0].usedMb, 100)
  assert.equal(state.volumes[0].pct, 20)
  assert.equal(state.limits.maxMb, 8000, 'MemTotal 16000MB 的一半 = 8000MB')
  assert.equal(state.namePrefix, 'DSHTmp')
})

test('dispatcher：win32 用 ImDisk 清点，盘符作挂载点', async () => {
  const d = createDispatcher({ environment: envFor(PLATFORM.windows, { available: ['imdisk'] }), exec: fakeExec() })
  assert.equal(d.platform, PLATFORM.windows)
  const state = await d.collect({ mount: 'Z:', usageOf })
  assert.equal(state.supported, true)
  assert.equal(state.volumes.length, 1)
  assert.equal(state.volumes[0].mountPoint, 'Z:')
  assert.equal(state.volumes[0].sizeMb, 512)
})

test('dispatcher：不支持的平台给空表 + error，不抛，limits 仍在', async () => {
  const d = createDispatcher({ environment: envFor('freebsd'), exec: fakeExec() })
  assert.equal(d.platform, PLATFORM.unknown)
  const state = await d.collect({ mount: '/tmp/x', usageOf })
  assert.equal(state.supported, false)
  assert.equal(state.error, 'unsupported-platform')
  assert.deepEqual(state.volumes, [])
  assert.equal(state.limits.defaultMb, 2000)
})

test('dispatcher：工具缺失时 supported=false + reason，不抛', async () => {
  const d = createDispatcher({ environment: envFor(PLATFORM.windows, { available: [] }), exec: fakeExec() })
  const state = await d.collect({ mount: 'Z:', usageOf })
  assert.equal(state.supported, false)
  assert.match(state.error, /imdisk/i)
})

test('dispatcher.create：按平台自动选工具，macOS 仍用 hdiutil 形状', async () => {
  const d = createDispatcher({
    environment: envFor(PLATFORM.mac, { available: ['hdiutil', 'diskutil'] }),
    exec: fakeExec(),
    darwinCreate: async () => ({ ok: true, name: 'DSHTmp', mountPoint: '/Volumes/DSHTmp' }),
  })
  const result = await d.create({ sizeMb: 256, mount: '/Volumes/DSHTmp', limits: { minMb: 64, maxMb: 8192 } })
  assert.equal(result.ok, true)
  assert.equal(result.name, 'DSHTmp')
})

test('dispatcher.create：linux 建 tmpfs，传绝对路径', async () => {
  const exec = fakeExec()
  const d = createDispatcher({
    environment: envFor(PLATFORM.linux, { available: ['mount', 'umount'], exists: ['/proc/meminfo'] }),
    exec,
    uid: 0,
  })
  const result = await d.create({ sizeMb: 256, mount: '/Volumes/DSHTmp' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.name, 'DSHTmp')
  assert.ok(exec.calls.some((call) => call[0] === 'mount'))
})

test('dispatcher.create：linux 未提权返回 needs-root，不抛', async () => {
  const exec = fakeExec()
  const d = createDispatcher({
    environment: envFor(PLATFORM.linux, { available: ['mount', 'umount'], exists: ['/proc/meminfo'] }),
    exec,
    uid: 1000,
  })
  const result = await d.create({ sizeMb: 256, mount: '/Volumes/DSHTmp' })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'needs-root')
})

test('dispatcher.create：win32 建 ImDisk 盘，传盘符', async () => {
  const exec = fakeExec()
  const d = createDispatcher({ environment: envFor(PLATFORM.windows, { available: ['imdisk'] }), exec })
  const result = await d.create({ sizeMb: 512, mount: 'Z:' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mountPoint, 'Z:')
  assert.ok(exec.calls.some((call) => call[0] === 'imdisk' && call[1] === '-a'))
})

test('dispatcher.create：不支持的平台返回 unsupported-platform', async () => {
  const d = createDispatcher({ environment: envFor('freebsd'), exec: fakeExec() })
  const result = await d.create({ sizeMb: 512, mount: '/x' })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'unsupported-platform')
})
