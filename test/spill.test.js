/**
 * spill.js 的测试：把一级条目从"内存盘"搬到"溢出目录"。
 *
 * 卷和溢出目录都是临时目录，不碰真实内存盘；断言的是"搬了什么、留下什么"，
 * 而不是具体字节数（du 的取整与文件系统有关）。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PROTECTED_NAMES } from '../src/host/contract.js'
import { spillVolume } from '../src/host/spill.js'

/** 建一个临时目录。 */
async function scratch(label) {
  return mkdtemp(join(tmpdir(), `tmpguard-${label}-`))
}

/** 往 path 写一个约 mb MiB 的文件。 */
async function fill(path, mb) {
  await writeFile(path, Buffer.alloc(mb * 1024 * 1024, 0x62))
}

/** 路径存在吗。 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

test('spillVolume：把一级条目搬到溢出目录，保护名留下', async () => {
  const mount = await scratch('spill-mount')
  const root = await scratch('spill-root')
  try {
    await mkdir(join(mount, 'alpha'))
    await fill(join(mount, 'alpha', 'a.bin'), 1)
    await mkdir(join(mount, 'beta'))
    await fill(join(mount, 'beta', 'b.bin'), 2)
    await writeFile(join(mount, 'loose.txt'), 'loose')
    // 嵌套的子目录不该被单独搬走
    await mkdir(join(mount, 'alpha', 'nested'))
    const protectedName = PROTECTED_NAMES[0]
    await mkdir(join(mount, protectedName))
    await fill(join(mount, protectedName, 'noise.bin'), 1)

    const result = await spillVolume({ mount, spillRoot: root, reason: 'threshold-spill' })

    assert.equal(result.moved, 3, `应搬走 3 项: ${JSON.stringify(result)}`)
    assert.ok(result.dest !== '', 'dest 应给出落点')
    assert.ok(result.dest.includes('threshold-spill'), `dest 应带 reason: ${result.dest}`)
    assert.equal(result.dest.includes(':'), false, `dest 不该含冒号: ${result.dest}`)
    assert.ok(result.spilledMb >= 3, `spilledMb 应至少 3: ${result.spilledMb}`)

    const landed = await readdir(result.dest)
    assert.deepEqual(landed.sort(), ['alpha', 'beta', 'loose.txt'])
    const alphaStats = await stat(join(result.dest, 'alpha'))
    assert.ok(alphaStats.isDirectory(), 'alpha 应作为目录整体搬走')

    const left = await readdir(mount)
    assert.deepEqual(left, [protectedName], `内存盘应只剩保护名: ${left.join(',')}`)
  } finally {
    await rm(mount, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('spillVolume：卷不在时什么都不做', async () => {
  const root = await scratch('spill-root-missing')
  try {
    const result = await spillVolume({
      mount: join(tmpdir(), 'tmpguard-no-such-mount'),
      spillRoot: root,
      reason: 'threshold-spill',
    })
    assert.deepEqual(result, { moved: 0, spilledMb: 0, dest: '' })
    // 不该留下任何空目录
    assert.deepEqual(await readdir(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('spillVolume：只有保护名时不制造空落点', async () => {
  const mount = await scratch('spill-mount-empty')
  const root = await scratch('spill-root-empty')
  try {
    await mkdir(join(mount, PROTECTED_NAMES[0]))
    const result = await spillVolume({ mount, spillRoot: root, reason: 'manual' })
    assert.deepEqual(result, { moved: 0, spilledMb: 0, dest: '' })
    assert.deepEqual(await readdir(root), [], '空落点应被收回')
  } finally {
    await rm(mount, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('spillVolume：跨文件系统（rename 会 EXDEV）也能搬走', async (t) => {
  // 真实场景就是跨文件系统：内存盘 /Volumes/DSHTmp → 磁盘上的 spillRoot。
  // rename() 在跨设备时必然 EXDEV，所以搬运用的是 mv 语义。
  // 找不到两个真正不同的文件系统时跳过，不去假设环境。
  const memory = process.platform === 'darwin' ? '/Volumes/DSHTmp' : null
  const disk = '/private/tmp'
  let pair = null
  try {
    if (memory !== null) {
      // statfs 不给 dev（那是 fstat 的字段），用 stat.st_dev 判断是否同一文件系统
      const [away, here] = await Promise.all([stat(memory), stat(disk)])
      if (away.dev !== here.dev) pair = { memory, disk }
    }
  } catch {
    pair = null
  }
  if (pair === null) {
    t.skip('本机没有两个不同的文件系统，跳过跨设备用例')
    return
  }

  const mount = await mkdtemp(join(pair.memory, 'tmpguard-xdev-mount-'))
  const root = await mkdtemp(join(pair.disk, 'tmpguard-xdev-root-'))
  try {
    await mkdir(join(mount, 'alpha'))
    await fill(join(mount, 'alpha', 'a.bin'), 1)

    const result = await spillVolume({ mount, spillRoot: root, reason: 'threshold-spill' })

    assert.equal(result.moved, 1, `跨设备也应搬走: ${JSON.stringify(result)}`)
    assert.ok(result.spilledMb >= 1, `spilledMb 应至少 1: ${result.spilledMb}`)
    assert.deepEqual(await readdir(result.dest), ['alpha'])
    assert.ok(result.dest.startsWith(root), '落点应在 spillRoot 下')
    assert.deepEqual(await readdir(mount), [], '内存盘应被腾空')
  } finally {
    await rm(mount, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('spillVolume：reason 里的路径分隔符与冒号被净化', async () => {
  const mount = await scratch('spill-mount-sanitize')
  const root = await scratch('spill-root-sanitize')
  try {
    await mkdir(join(mount, 'work'))
    const result = await spillVolume({ mount, spillRoot: root, reason: 'ai-failed:parse/bad reason' })
    assert.equal(result.moved, 1)
    const base = result.dest.split('/').pop()
    assert.ok(!base.includes('/'), `落点名不该带斜杠: ${base}`)
    assert.ok(!base.includes(':'), `落点名不该带冒号: ${base}`)
    assert.ok(!base.includes(' '), `落点名不该带空格: ${base}`)
    assert.ok(await exists(result.dest), '落点应真实存在')
  } finally {
    await rm(mount, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})
