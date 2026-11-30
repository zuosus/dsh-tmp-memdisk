/**
 * 侧栏用的轻量用量快照。
 *
 * 侧栏那一行是常驻的：每两秒刷一次。所以这条链路必须只做 statfs，一次子进程
 * 都不起（hdiutil / diskutil / Get-Volume 都归状态接口管），并且要能扛住多个
 * 浏览器标签同时轮询——TTL 缓存与并发合流因此是行为要求，不是优化项。
 *
 * 验收口径（Given / When / Then）：
 *   * 卷在 → 原样给出 mounted / pct / usedMb / totalMb，并带上卷名；
 *   * 卷不在或测量抛错 → mounted:false + 零值，绝不抛（侧栏不能因为一次测量失败报错）；
 *   * 卷名优先级：调用方给的 name > 清点里观察到的同名挂载点 > 挂载点 basename；
 *   * TTL 内重复调用只测一次；并发调用合流成一次；超过 TTL 重新测。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createUsageSnapshot, volumeNameFromMount } from '../src/host/usage-snapshot.js'

/** 记录调用次数的假 readUsage。 */
function fakeUsage(results) {
  const calls = []
  const queue = Array.isArray(results) ? results.slice() : [results]
  return {
    calls,
    async readUsage(mount) {
      calls.push(mount)
      const next = queue.length > 1 ? queue.shift() : queue[0]
      if (next instanceof Error) throw next
      return { mounted: true, mount, totalMb: 2048, usedMb: 860, freeMb: 1188, pct: 42, ...next }
    },
  }
}

test('volumeNameFromMount：取挂载点最后一段，去掉尾斜杠', () => {
  assert.equal(volumeNameFromMount('/Volumes/DSHTmp-2'), 'DSHTmp-2')
  assert.equal(volumeNameFromMount('/Volumes/DSHTmp/'), 'DSHTmp')
  assert.equal(volumeNameFromMount('/tmp/dsh/DSHTmp'), 'DSHTmp')
})

test('volumeNameFromMount：Windows 盘符保留冒号，空路径给空串', () => {
  assert.equal(volumeNameFromMount('X:\\'), 'X:')
  assert.equal(volumeNameFromMount('X:'), 'X:')
  assert.equal(volumeNameFromMount('\\\\server\\share'), 'share')
  assert.equal(volumeNameFromMount(''), '')
  assert.equal(volumeNameFromMount(null), '')
  assert.equal(volumeNameFromMount('/'), '')
})

test('快照：挂载中给出名称、百分比与体积', async () => {
  const probe = fakeUsage({})
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
  })
  const value = await snapshot()
  assert.equal(value.mount, '/Volumes/DSHTmp')
  assert.equal(value.name, 'DSHTmp', '没有显式卷名时用挂载点 basename')
  assert.equal(value.mounted, true)
  assert.equal(value.pct, 42)
  assert.equal(value.usedMb, 860)
  assert.equal(value.totalMb, 2048)
  assert.equal(typeof value.at, 'string')
  assert.ok(!Number.isNaN(Date.parse(value.at)), 'at 必须是 ISO 时间戳')
})

test('快照：调用方给的 name 优先于 basename', async () => {
  const probe = fakeUsage({})
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: 'DSHTmp-adopted' }),
  })
  assert.equal((await snapshot()).name, 'DSHTmp-adopted')
})

test('快照：清点观察到的卷名优先于 basename（Windows 只有盘符）', async () => {
  const probe = fakeUsage({})
  const { snapshot, observe } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: 'X:', name: '' }),
  })
  observe([{ mountPoint: 'X:', name: 'DSHTmp-3' }, { mountPoint: 'Y:', name: 'DSHTmp-9' }])
  const value = await snapshot()
  assert.equal(value.name, 'DSHTmp-3')
})

test('快照：observe 只接受形状合法的条目，坏数据不影响后续取名', async () => {
  const probe = fakeUsage({})
  const { snapshot, observe } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
  })
  observe(null)
  observe([null, { name: 'X' }, { mountPoint: '/Volumes/DSHTmp', name: '' }])
  assert.equal((await snapshot()).name, 'DSHTmp')
})

test('快照：卷未挂载时给零值但仍然带名字，让侧栏能说"未挂载"', async () => {
  const probe = fakeUsage({ mounted: false, totalMb: 0, usedMb: 0, freeMb: 0, pct: 0 })
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
  })
  const value = await snapshot()
  assert.equal(value.mounted, false)
  assert.equal(value.name, 'DSHTmp')
  assert.equal(value.pct, 0)
})

test('快照：测量抛错时按未挂载返回，不把异常抛给路由', async () => {
  const probe = fakeUsage(new Error('statfs EPERM'))
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
  })
  const value = await snapshot()
  assert.equal(value.mounted, false)
  assert.equal(value.pct, 0)
  assert.equal(value.error, 'statfs EPERM', '带上原因，前端能显示"占用未知"而不是假装 0%')
})

test('快照：target 抛错时也给出一份合法对象，不抛', async () => {
  const probe = fakeUsage({})
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target() { throw new Error('no mount') },
  })
  const value = await snapshot()
  assert.equal(value.mounted, false)
  assert.equal(value.mount, '')
})

test('快照：TTL 内重复调用只测一次，超过 TTL 才重测', async () => {
  const probe = fakeUsage({})
  let clock = 1_000_000
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
    ttlMs: 1000,
    now: () => clock,
  })
  const first = await snapshot()
  const second = await snapshot()
  assert.equal(probe.calls.length, 1, 'TTL 内不该再量一次')
  assert.equal(second, first, '同一份缓存对象，避免无谓重渲染')
  clock += 1001
  const third = await snapshot()
  assert.equal(probe.calls.length, 2)
  assert.notEqual(third, first)
})

test('快照：并发调用合流成一次测量', async () => {
  const probe = fakeUsage({})
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
    ttlMs: 0,
  })
  const [a, b] = await Promise.all([snapshot(), snapshot()])
  assert.equal(probe.calls.length, 1, '两个标签同时轮询只量一次盘')
  assert.equal(a, b)
})

test('快照：百分比与体积被夹成可显示的非负整数', async () => {
  const probe = fakeUsage({ pct: 142.7, usedMb: -5, totalMb: '2048' })
  const { snapshot } = createUsageSnapshot({
    readUsage: probe.readUsage,
    target: () => ({ mount: '/Volumes/DSHTmp', name: '' }),
  })
  const value = await snapshot()
  assert.equal(value.pct, 100)
  assert.equal(value.usedMb, 0)
  assert.equal(value.totalMb, 2048)
})
