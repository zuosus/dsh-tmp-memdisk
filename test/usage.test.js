/**
 * usage.js 的测试：只读测量。
 *
 * 全部在临时目录上构造假卷，不碰真实内存盘；`du` 用系统自带的，不 mock，
 * 这样测的是"实际跑出来的数字"而不是我们的假设。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ENTRY_LIMIT, PROTECTED_NAMES } from '../src/host/contract.js'
import {
  countReports,
  listVolumeEntries,
  readSpillStats,
  readVolumeUsage,
} from '../src/host/usage.js'

/** 建一个临时目录当假卷；调用方负责在 finally 里删掉。 */
async function scratch(label) {
  return mkdtemp(join(tmpdir(), `tmpguard-${label}-`))
}

/** 往 path 写一个约 mb MiB 的文件，用来给条目制造体积。 */
async function fill(path, mb) {
  await writeFile(path, Buffer.alloc(mb * 1024 * 1024, 0x61))
}

test('readVolumeUsage：正常卷给出总量/已用/可用与整数百分比', async () => {
  const dir = await scratch('usage-ok')
  try {
    await fill(join(dir, 'data.bin'), 1)
    const usage = await readVolumeUsage(dir)

    assert.equal(usage.mounted, true)
    assert.equal(usage.mount, dir)
    assert.ok(usage.totalMb > 0, 'totalMb 应大于 0')
    assert.ok(Number.isInteger(usage.pct), 'pct 应是整数')
    assert.ok(usage.pct >= 0 && usage.pct <= 100, `pct 越界: ${usage.pct}`)
    assert.ok(usage.usedMb >= 1, `刚写了文件，usedMb 至少 1: ${usage.usedMb}`)
    assert.ok(usage.freeMb > 0, '可用空间应大于 0')
    // 三数同源（blocks/bfree），允许四舍五入差 1
    assert.ok(
      Math.abs(usage.usedMb + usage.freeMb - usage.totalMb) <= 1,
      `used+free 应约等于 total: ${usage.usedMb}+${usage.freeMb} vs ${usage.totalMb}`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readVolumeUsage：卷不存在时返回全零且不抛', async () => {
  const missing = join(tmpdir(), 'tmpguard-definitely-missing-volume')
  const usage = await readVolumeUsage(missing)
  assert.deepEqual(usage, {
    mounted: false,
    mount: missing,
    totalMb: 0,
    usedMb: 0,
    freeMb: 0,
    pct: 0,
  })
})

test('readVolumeUsage：传空值也不抛', async () => {
  const usage = await readVolumeUsage('')
  assert.equal(usage.mounted, false)
  assert.equal(usage.pct, 0)
})

test('listVolumeEntries：按体积降序、跳过保护名、给出年龄', async () => {
  const dir = await scratch('usage-entries')
  try {
    await mkdir(join(dir, 'small'))
    await fill(join(dir, 'small', 'a.bin'), 1)
    await mkdir(join(dir, 'big'))
    await fill(join(dir, 'big', 'b.bin'), 3)
    // 受保护的目录即使很大也不能出现
    for (const name of PROTECTED_NAMES.slice(0, 2)) {
      await mkdir(join(dir, name))
      await fill(join(dir, name, 'noise.bin'), 2)
    }
    // 一个 90 分钟前修改过的条目
    const stale = join(dir, 'stale')
    await mkdir(stale)
    await fill(join(stale, 'c.bin'), 1)
    const old = new Date(Date.now() - 90 * 60_000)
    await utimes(stale, old, old)

    const entries = await listVolumeEntries(dir, { limit: 10 })
    const names = entries.map((entry) => entry.name)

    assert.deepEqual(names.slice(0, 2), ['big', 'small'], `应按体积降序: ${names.join(',')}`)
    for (const name of PROTECTED_NAMES) {
      assert.ok(!names.includes(name), `保护名不该出现: ${name}`)
    }
    const big = entries.find((entry) => entry.name === 'big')
    assert.equal(big.path, join(dir, 'big'))
    assert.ok(big.mb >= 3, `big 的体积应至少 3MB: ${big.mb}`)
    const small = entries.find((entry) => entry.name === 'small')
    assert.ok(small.mb >= 1 && small.mb < big.mb, `体积应单调: ${small.mb} < ${big.mb}`)

    const staleEntry = entries.find((entry) => entry.name === 'stale')
    assert.ok(staleEntry, 'stale 应出现')
    assert.ok(
      staleEntry.ageMinutes >= 89 && staleEntry.ageMinutes <= 92,
      `ageMinutes 应约 90: ${staleEntry.ageMinutes}`,
    )
    assert.ok(Number.isInteger(big.ageMinutes), 'ageMinutes 应取整')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listVolumeEntries：limit 生效，默认上限是 ENTRY_LIMIT', async () => {
  const dir = await scratch('usage-limit')
  try {
    for (let i = 0; i < ENTRY_LIMIT + 3; i += 1) {
      const sub = join(dir, `entry-${String(i).padStart(2, '0')}`)
      await mkdir(sub)
      await writeFile(join(sub, 'x.txt'), 'x')
    }
    const limited = await listVolumeEntries(dir, { limit: 5 })
    assert.equal(limited.length, 5)

    const byDefault = await listVolumeEntries(dir)
    assert.equal(byDefault.length, ENTRY_LIMIT)
    // 同名条目顺序稳定（同样体积时按名字升序）
    const again = await listVolumeEntries(dir)
    assert.deepEqual(
      again.map((entry) => entry.name),
      byDefault.map((entry) => entry.name),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listVolumeEntries：名字里带空格也能量到体积', async () => {
  const dir = await scratch('usage-space')
  try {
    const name = 'my test dir'
    await mkdir(join(dir, name))
    await fill(join(dir, name, 'a.bin'), 2)

    const entries = await listVolumeEntries(dir)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].name, name)
    assert.ok(entries[0].mb >= 2, `带空格的名字应量到体积: ${entries[0].mb}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listVolumeEntries：卷不存在时返回空数组', async () => {
  const entries = await listVolumeEntries(join(tmpdir(), 'tmpguard-no-such-volume'))
  assert.deepEqual(entries, [])
})

test('readSpillStats：给出溢出目录体积与一级条目数', async () => {
  const root = await scratch('usage-spill')
  try {
    await mkdir(join(root, '20260101-000000-warn'))
    await fill(join(root, '20260101-000000-warn', 'a.bin'), 1)
    await mkdir(join(root, '20260101-000100-critical'))
    await fill(join(root, '20260101-000100-critical', 'b.bin'), 1)

    const stats = await readSpillStats(root)
    assert.equal(stats.spillEntries, 2)
    assert.ok(typeof stats.spillMb === 'number' && stats.spillMb >= 2, `应至少 2MB: ${stats.spillMb}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readSpillStats：目录不存在时返回零', async () => {
  const stats = await readSpillStats(join(tmpdir(), 'tmpguard-no-such-spill'))
  assert.deepEqual(stats, { spillMb: 0, spillEntries: 0 })
})

test('countReports：只数 JSON 报告，目录缺失算 0', async () => {
  const dir = await scratch('usage-reports')
  try {
    await writeFile(join(dir, 'report-20260101-000000.json'), '{}')
    await writeFile(join(dir, 'plugin-20260101-000001-cleanup-ai.json'), '{}')
    await writeFile(join(dir, 'notes.txt'), 'x')
    assert.equal(await countReports(dir), 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  assert.equal(await countReports(join(tmpdir(), 'tmpguard-no-such-reports')), 0)
})
