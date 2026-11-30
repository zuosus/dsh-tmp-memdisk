/**
 * 卷内收割与溢出清理的 IO 层测试。
 *
 * 与 reclaim.test.js 的分工：那边钉纯策略（选谁），这边钉真实文件系统上的
 * 后果（真的搬了谁、真的删了谁、新鲜的有没有被动过）。
 *
 * 两个必须证明的行为：
 *   1. 正在写的目录（顶层 mtime 新，或子文件新）不会被搬走——这是 2026-12-01
 *      实测「排水打断正在跑的测试」那次的回归护栏；
 *   2. 溢出目录按保质期与总量上限清理，而且只删该删的。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { pruneSpill, spillStale } from '../src/host/spill.js'

/** 建一个临时目录。 */
async function scratch(label) {
  return mkdtemp(join(tmpdir(), `tmpguard-${label}-`))
}

/** 目录存在吗。 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 把一个目录（含下级）的 mtime 推到 N 分钟前。 */
async function ageDir(path, minutes) {
  const when = new Date(Date.now() - minutes * 60_000)
  const names = await readdir(path, { withFileTypes: true })
  for (const dirent of names) {
    const child = join(path, dirent.name)
    if (dirent.isDirectory()) await ageDir(child, minutes)
    await utimes(child, when, when)
  }
  await utimes(path, when, when)
}

test('spillStale：只搬陈旧条目，新鲜条目留在卷里', async () => {
  const mount = await scratch('stale-mount')
  const root = await scratch('stale-root')

  await mkdir(join(mount, 'old-build'))
  await writeFile(join(mount, 'old-build', 'a.txt'), 'x')
  await ageDir(join(mount, 'old-build'), 60)

  await mkdir(join(mount, 'running-test'))
  await writeFile(join(mount, 'running-test', 'hot.bin'), 'y')

  const result = await spillStale({ mount, spillRoot: root, ageMinutes: 10 })
  assert.equal(result.moved, 1)
  assert.equal(await exists(join(mount, 'old-build')), false)
  assert.equal(await exists(join(mount, 'running-test')), true)
})

test('spillStale：顶层目录 mtime 很老、但里面有新写入时，整目录都不搬', async () => {
  const mount = await scratch('hotchild-mount')
  const root = await scratch('hotchild-root')

  await mkdir(join(mount, 'long-running'))
  await writeFile(join(mount, 'long-running', 'seed.txt'), 'x')
  await ageDir(join(mount, 'long-running'), 90)
  // 目录整体推到 90 分钟前之后，再往里写一个新文件：只有子文件是新的。
  await writeFile(join(mount, 'long-running', 'fresh.bin'), 'z')

  const result = await spillStale({ mount, spillRoot: root, ageMinutes: 10 })
  assert.equal(result.moved, 0)
  assert.equal(await exists(join(mount, 'long-running')), true)
})

test('spillStale：一个陈旧的都没有时不动手，也不创建空溢出目录', async () => {
  const mount = await scratch('none-mount')
  const root = await scratch('none-root')
  await mkdir(join(mount, 'fresh'))
  await writeFile(join(mount, 'fresh', 'a.txt'), 'x')

  const result = await spillStale({ mount, spillRoot: root, ageMinutes: 10 })
  assert.equal(result.moved, 0)
  assert.deepEqual(await readdir(root), [])
})

test('pruneSpill：过保质期的溢出目录被删，未过期的留下', async () => {
  const root = await scratch('prune-root')
  const fresh = join(root, '20990101-000000-warn')
  await mkdir(fresh, { recursive: true })
  await writeFile(join(fresh, 'a.bin'), 'x')

  // 目录名里的时间戳是 2020 年 → 早就过期
  const old = join(root, '20200101-000000-warn')
  await mkdir(old, { recursive: true })
  await writeFile(join(old, 'b.bin'), 'x')

  const result = await pruneSpill({ spillRoot: root, maxMb: 4096, ttlDays: 7 })
  assert.equal(result.removed, 1)
  assert.equal(await exists(old), false)
  assert.equal(await exists(fresh), true)
})

test('pruneSpill：空目录 / 不存在的溢出目录都不抛', async () => {
  const root = await scratch('prune-empty')
  assert.equal((await pruneSpill({ spillRoot: root, maxMb: 10, ttlDays: 7 })).removed, 0)
  assert.equal((await pruneSpill({ spillRoot: join(root, 'nope'), maxMb: 10, ttlDays: 7 })).removed, 0)
})
