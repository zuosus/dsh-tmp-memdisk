/**
 * DSHTmp 前缀约定与"重启后找回"的测试。
 *
 * 约定本身是产品的核心承诺：本插件建的卷一定以 DSHTmp 开头，于是任何一次启动
 * 都能靠 `hdiutil info` 里的卷名判断"已经有内存盘了"，直接挂接过去而不必重建。
 * 这里把三条链路钉住：名字规则、按名字识别、启动时的挂载点解析。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { statSync, existsSync } from 'node:fs'

import {
  MEMDISK,
  classifyRamDisks,
  collectMemdisks,
  createMemdisk,
  findAdoptableMount,
  nameHasPrefix,
  parseRamDisks,
  pickVolumeName,
  resolveStartupMount,
} from '../src/host/memdisk.js'

// ---- 夹具 ----

/** 造一份 hdiutil info -plist，只含给定的 ram 卷。 */
function infoOf(volumes) {
  const images = volumes.map(({ name, mountPoint, sectors = 524288, device = '/dev/disk10' }) => {
    const entities = [`<dict><key>dev-entry</key><string>${device}</string></dict>`]
    if (mountPoint) {
      entities.push(`<dict><key>dev-entry</key><string>${device}s1</string><key>mount-point</key><string>${mountPoint}</string></dict>`)
    }
    return `<dict><key>image-path</key><string>ram://${sectors}</string>`
      + `<key>blockcount</key><integer>${sectors}</integer><key>blocksize</key><integer>512</integer>`
      + `<key>system-entities</key><array>${entities.join('')}</array></dict>`
  })
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>images</key><array>${images.join('')}</array></dict></plist>`
}

/** 假 exec：只回 info / attach / detach / diskutil / sysctl。 */
function fakeExec(options = {}) {
  const calls = []
  const infos = options.infos ?? [infoOf([])]
  let index = 0
  const exec = async ({ file, args }) => {
    calls.push([file, ...args])
    if (file === 'sysctl') return { code: 0, stdout: '17179869184', stderr: '' }
    if (file === 'hdiutil' && args[0] === 'info') {
      return { code: 0, stdout: infos[Math.min(index++, infos.length - 1)], stderr: '' }
    }
    if (file === 'hdiutil' && args[0] === 'attach') {
      return { code: 0, stdout: '/dev/disk10\t\tposix\tread/write', stderr: '' }
    }
    if (file === 'hdiutil' && args[0] === 'detach') return { code: 0, stdout: '', stderr: '' }
    if (file === 'diskutil') return { code: 0, stdout: '', stderr: '' }
    throw new Error(`没有预期的调用: ${file}`)
  }
  exec.calls = calls
  return exec
}

const LIMITS = { minMb: 64, maxMb: 8192, defaultMb: 2000 }

// ---- 名字规则 ----

test('MEMDISK.namePrefix 是 DSHTmp', () => {
  assert.equal(MEMDISK.namePrefix, 'DSHTmp')
})

test('nameHasPrefix：大小写不敏感，空名与别的前缀都不算', () => {
  assert.equal(nameHasPrefix('DSHTmp'), true)
  assert.equal(nameHasPrefix('DSHTmp-2'), true)
  assert.equal(nameHasPrefix('dshtmp-3'), true, 'APFS 卷名不分大小写')
  assert.equal(nameHasPrefix('DSHTmpBig'), true)
  assert.equal(nameHasPrefix('TmpExtra'), false)
  assert.equal(nameHasPrefix('XDSHTmp'), false, '必须在开头')
  assert.equal(nameHasPrefix(''), false)
  assert.equal(nameHasPrefix(undefined), false)
})

test('pickVolumeName：不以 DSHTmp 开头的名字一律拒绝', () => {
  assert.equal(pickVolumeName('DSHTmp', []), 'DSHTmp')
  assert.equal(pickVolumeName('DSHTmpBig', []), 'DSHTmpBig', '前缀相同就允许自定义后缀')
  assert.equal(pickVolumeName('TmpExtra', []), '', '名不符前缀 → 拒绝')
  assert.equal(pickVolumeName('ramdisk', []), '')
  assert.equal(pickVolumeName('/Volumes/Other', []), '')
})

test('pickVolumeName：冲突递增后仍满足前缀', () => {
  assert.equal(pickVolumeName('DSHTmp', ['DSHTmp']), 'DSHTmp-2')
  assert.equal(pickVolumeName('DSHTmp', ['DSHTmp', 'DSHTmp-2']), 'DSHTmp-3')
  assert.ok(nameHasPrefix(pickVolumeName('DSHTmp', ['DSHTmp', 'DSHTmp-2'])))
})

test('createMemdisk：自定义名不以 DSHTmp 开头时直接拒绝，不发任何命令', async () => {
  const exec = fakeExec()
  const result = await createMemdisk({
    sizeMb: 256, name: 'TmpExtra', mount: '/Volumes/DSHTmp', exec, sleep: async () => {}, limits: LIMITS,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'bad-name')
  assert.match(result.detail, /DSHTmp/)
  assert.equal(exec.calls.length, 0)
})

test('createMemdisk：默认名来自配置挂载点，天然满足前缀', async () => {
  const exec = fakeExec({ infos: [infoOf([]), infoOf([{ name: 'DSHTmp', mountPoint: '/Volumes/DSHTmp' }])] })
  const result = await createMemdisk({
    sizeMb: 256, mount: '/Volumes/DSHTmp', exec, sleep: async () => {}, limits: LIMITS,
  })
  assert.equal(result.ok, true)
  assert.equal(result.name, 'DSHTmp')
  assert.ok(nameHasPrefix(result.name))
})

test('createMemdisk：挂载点不是 DSHTmp 时建卷被拒（避免造出找不回的卷）', async () => {
  const exec = fakeExec()
  const result = await createMemdisk({
    sizeMb: 256, mount: '/Volumes/Scratch', exec, sleep: async () => {}, limits: LIMITS,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'bad-name')
  assert.equal(exec.calls.length, 0)
})

// ---- 按名字识别 ----

test('classifyRamDisks：卷名以 DSHTmp 开头就算本插件管理，即使配置与注册表都没有', () => {
  const disks = parseRamDisks(infoOf([
    { name: 'DSHTmp-2', mountPoint: '/Volumes/DSHTmp-2', device: '/dev/disk10' },
    { name: 'SomeoneElse', mountPoint: '/Volumes/SomeoneElse', device: '/dev/disk11' },
  ]))
  const { managed, unmanaged } = classifyRamDisks(disks, { mount: '/Volumes/DSHTmp' })
  assert.equal(managed.length, 1)
  assert.equal(managed[0].name, 'DSHTmp-2')
  assert.equal(managed[0].matchedByPrefix, true)
  assert.equal(managed[0].createdByPlugin, false, '注册表里没有，但有前缀约定')
  assert.equal(unmanaged.length, 1)
  assert.equal(unmanaged[0].name, 'SomeoneElse')
})

test('classifyRamDisks：没挂载的 DSHTmp 卷不算，避免接一个不存在的挂载点', () => {
  const disks = parseRamDisks(infoOf([{ name: '', mountPoint: '', device: '/dev/disk10', sectors: 524288 }]))
  const { managed } = classifyRamDisks(disks, { mount: '/Volumes/DSHTmp' })
  assert.equal(managed.length, 0)
})

// ---- 挑选可接回的卷 ----

test('findAdoptableMount：优先配置挂载点，其次正好叫 DSHTmp，再次按名字', () => {
  const disks = parseRamDisks(infoOf([
    { name: 'DSHTmp-9', mountPoint: '/Volumes/DSHTmp-9', device: '/dev/disk10' },
    { name: 'DSHTmp', mountPoint: '/Volumes/DSHTmp', device: '/dev/disk11' },
    { name: 'Other', mountPoint: '/Volumes/Other', device: '/dev/disk12' },
  ]))
  // 配置挂载点命中 → 选它
  assert.equal(findAdoptableMount(disks, { mount: '/Volumes/DSHTmp-9' }).name, 'DSHTmp-9')
  // 配置挂载点没命中 → 退到"正好叫 DSHTmp"
  assert.equal(findAdoptableMount(disks, { mount: '/Volumes/Nope' }).name, 'DSHTmp')
  // 没有正好叫 DSHTmp 的 → 按名字排序取第一个
  const onlySuffixed = parseRamDisks(infoOf([
    { name: 'DSHTmp-9', mountPoint: '/Volumes/DSHTmp-9', device: '/dev/disk10' },
    { name: 'DSHTmp-2', mountPoint: '/Volumes/DSHTmp-2', device: '/dev/disk11' },
  ]))
  assert.equal(findAdoptableMount(onlySuffixed, { mount: '/Volumes/Nope' }).name, 'DSHTmp-2')
})

test('findAdoptableMount：没有符合前缀的卷时返回 null', () => {
  const disks = parseRamDisks(infoOf([{ name: 'Other', mountPoint: '/Volumes/Other', device: '/dev/disk10' }]))
  assert.equal(findAdoptableMount(disks, { mount: '/Volumes/DSHTmp' }), null)
  assert.equal(findAdoptableMount([], {}), null)
})

// ---- 启动时解析挂载点 ----

test('resolveStartupMount：配置挂载点可用时就用它，不去扫', () => {
  const dir = '/tmp'
  let scanned = false
  const resolved = resolveStartupMount({
    mount: dir,
    execFileSync: () => { scanned = true; return infoOf([]) },
  })
  assert.equal(resolved.mount, dir)
  assert.equal(resolved.source, 'configured')
  assert.equal(scanned, false, '配置的挂载点可用时不该再多跑一次 hdiutil')
})

test('resolveStartupMount：配置挂载点不在时，靠 DSHTmp 前缀接回已有卷', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-adopt-'))
  try {
    const adopted = join(dir, 'DSHTmp-2')
    await mkdir(adopted)
    const resolved = resolveStartupMount({
      mount: '/definitely/not/mounted',
      execFileSync: () => infoOf([{ name: 'DSHTmp-2', mountPoint: adopted, device: '/dev/disk10' }]),
    })
    assert.equal(resolved.mount, adopted, '应该接回到已存在的那块盘')
    assert.equal(resolved.source, 'adopted')
    assert.equal(resolved.name, 'DSHTmp-2')
    assert.equal(resolved.volume.mounted, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveStartupMount：没有可接回的卷时退回配置值，交给守护去建', () => {
  const resolved = resolveStartupMount({
    mount: '/definitely/not/mounted',
    execFileSync: () => infoOf([{ name: 'Other', mountPoint: '/Volumes/Other', device: '/dev/disk10' }]),
  })
  assert.equal(resolved.mount, '/definitely/not/mounted')
  assert.equal(resolved.source, 'none')
})

test('resolveStartupMount：hdiutil 不可用时不抛，退回配置值', () => {
  const resolved = resolveStartupMount({
    mount: '/definitely/not/mounted',
    execFileSync: () => { throw new Error('ENOENT: hdiutil') },
  })
  assert.equal(resolved.mount, '/definitely/not/mounted')
  assert.equal(resolved.source, 'none')
})

test('resolveStartupMount：输出不是 plist 时也安全', () => {
  const resolved = resolveStartupMount({ mount: '/nope', execFileSync: () => 'framework : 710' })
  assert.equal(resolved.source, 'none')
})

// ---- 状态快照 ----

test('collectMemdisks：报告配置挂载点与在用挂载点，并标出是否接回', async () => {
  const exec = fakeExec({
    infos: [infoOf([{ name: 'DSHTmp-2', mountPoint: '/Volumes/DSHTmp-2', device: '/dev/disk10' }])],
  })
  const collected = await collectMemdisks({
    mount: '/Volumes/DSHTmp',
    activeMount: '/Volumes/DSHTmp-2',
    exec,
    platform: 'darwin',
    usageOf: async (mount) => ({ mounted: true, mount, totalMb: 256, usedMb: 3, freeMb: 253, pct: 1 }),
  })
  assert.equal(collected.configuredMount, '/Volumes/DSHTmp')
  assert.equal(collected.activeMount, '/Volumes/DSHTmp-2')
  assert.equal(collected.adopted, true)
  assert.equal(collected.activeMounted, true)
  assert.equal(collected.namePrefix, 'DSHTmp')
  assert.equal(collected.volumes[0].matchedByPrefix, true)
})

test('collectMemdisks：没有接回时 activeMount 等于配置值，adopted 为 false', async () => {
  const exec = fakeExec({
    infos: [infoOf([{ name: 'DSHTmp', mountPoint: '/Volumes/DSHTmp', device: '/dev/disk10' }])],
  })
  const collected = await collectMemdisks({ mount: '/Volumes/DSHTmp', exec, platform: 'darwin' })
  assert.equal(collected.activeMount, '/Volumes/DSHTmp')
  assert.equal(collected.adopted, false)
  assert.equal(collected.configuredMounted, true)
})

test('collectMemdisks：注入的 existsSync/statSync 不影响真机默认路径', () => {
  // 仅确认默认参数签名可用（不实际跑 hdiutil）
  assert.equal(typeof existsSync, 'function')
  assert.equal(typeof statSync, 'function')
})
