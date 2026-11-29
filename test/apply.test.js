/**
 * 装配层的冒烟测试：真的调用插件的 apply()，验证它注册了 effect、能干净地卸载。
 *
 * 这里用一个极简的假 ctx（只提供 effect / get / logger），内存盘指向临时目录，
 * 守护脚本与报告目录也放临时目录，所以不会碰用户真实环境。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config, inject } from '../index.js'

/** 极简 Cordis 上下文替身。 */
function fakeContext(services = {}) {
  const disposers = []
  const logs = []
  return {
    disposers,
    logs,
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    get(name) {
      return services[name]
    },
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    services,
  }
}

test('入口声明 webServer 为硬依赖，配置页状态接口才能注册', () => {
  assert.ok(Array.isArray(inject), '入口须导出 inject 数组')
  assert.ok(inject.includes('webServer'), '未声明 webServer 时 ctx.webServer 不可访问，三条 HTTP 路由会被静默跳过')
})

test('Config：导出的 schema 能把默认值补全，且四个字段是 volatile', () => {
  const resolved = Config({})
  // volatile 字段交给插件的是 { get() } 引用（改值不重启），读值要走 get()
  const read = (value) => (value && typeof value.get === 'function' ? value.get() : value)
  assert.equal(read(resolved.aiCleanup), false, '默认不允许 AI 清理')
  assert.equal(read(resolved.aiCleanupThresholdPct), 90)
  assert.equal(read(resolved.aiCleanupModel), '')
  assert.equal(read(resolved.notifyOnCleanup), true, '默认推送通知')
  assert.equal(typeof resolved.aiCleanup.get, 'function', 'aiCleanup 必须是 volatile 引用')
  assert.equal(typeof resolved.aiCleanupThresholdPct.get, 'function')
  assert.equal(typeof resolved.aiCleanupModel.get, 'function')
  assert.equal(typeof resolved.notifyOnCleanup.get, 'function')
  assert.equal(typeof resolved.injectOnSurge.get, 'function', 'injectOnSurge 必须是 volatile 引用')
  assert.equal(read(resolved.injectOnSurge), false, '激增注入默认关闭')
  assert.equal(typeof resolved.surgeDeltaMb.get, 'function')
  assert.equal(typeof resolved.surgeCooldownMinutes.get, 'function')
  assert.equal(resolved.mount, '/Volumes/DSHTmp', '普通字段给的是字面量')
  assert.equal(resolved.intervalSeconds, 60)
})

test('apply 注册一个 effect，卸载时还原环境变量并写 plugin-unloaded 报告', async () => {
  const mount = await mkdtemp(join(tmpdir(), 'tmpguard-mount-'))
  const data = await mkdtemp(join(tmpdir(), 'tmpguard-data-'))
  const logs = join(data, 'logs')
  const before = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }
  try {
    const ctx = fakeContext()
    apply(ctx, {
      mount,
      reportDir: logs,
      spillRoot: join(data, 'spill'),
      guardScript: join(data, 'missing-tmpguard.sh'),
      intervalSeconds: 3600,
      redirectProcessTmp: true,
      aiCleanup: false,
      aiCleanupThresholdPct: 90,
      notifyOnCleanup: false,
    })
    assert.equal(ctx.disposers.length, 1, 'apply 应注册恰好一个可卸载的 effect')
    assert.equal(process.env.TMPDIR, mount, 'TMPDIR 应被重定向到内存盘')

    for (const dispose of ctx.disposers) await dispose()
    assert.equal(process.env.TMPDIR, before.TMPDIR, '卸载后应还原 TMPDIR')

    const files = await readdir(logs).catch(() => [])
    assert.ok(files.some((name) => name.includes('redirect-applied')), '应写重定向报告')
    assert.ok(files.some((name) => name.includes('plugin-unloaded')), '应写卸载报告')
  } finally {
    if (before.TMPDIR === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = before.TMPDIR
    if (before.TMP === undefined) delete process.env.TMP
    else process.env.TMP = before.TMP
    if (before.TEMP === undefined) delete process.env.TEMP
    else process.env.TEMP = before.TEMP
    await rm(mount, { recursive: true, force: true })
    await rm(data, { recursive: true, force: true })
  }
})

test('apply 在没有内存盘时不抛，只跳过重定向', async () => {
  const data = await mkdtemp(join(tmpdir(), 'tmpguard-data-'))
  try {
    const ctx = fakeContext()
    apply(ctx, {
      mount: '/definitely/not/a/mount',
      reportDir: join(data, 'logs'),
      spillRoot: join(data, 'spill'),
      guardScript: join(data, 'missing.sh'),
      intervalSeconds: 3600,
      redirectProcessTmp: true,
    }, { execFileSync: () => { throw new Error('ENOENT: hdiutil') } })
    const files = await readdir(join(data, 'logs')).catch(() => [])
    assert.ok(files.some((name) => name.includes('redirect-skipped')), '应记录跳过原因')
    for (const dispose of ctx.disposers) await dispose()
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

test('apply 重启后靠 DSHTmp 前缀接回已有卷，并把 TMPDIR 指过去', async () => {
  const data = await mkdtemp(join(tmpdir(), 'tmpguard-data-'))
  const adopted = await mkdtemp(join(tmpdir(), 'DSHTmp-2-'))
  const before = process.env.TMPDIR
  try {
    const plist = `<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array><dict>`
      + `<key>image-path</key><string>ram://524288</string>`
      + `<key>blockcount</key><integer>524288</integer><key>blocksize</key><integer>512</integer>`
      + `<key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk10</string></dict>`
      + `<dict><key>dev-entry</key><string>/dev/disk10s1</string><key>mount-point</key><string>${adopted}</string></dict>`
      + `</array></dict></array></dict></plist>`
    const ctx = fakeContext()
    apply(ctx, {
      // 配置的挂载点在重启后已经不存在（比如换了一块卷）
      mount: '/definitely/not/a/mount',
      reportDir: join(data, 'logs'),
      spillRoot: join(data, 'spill'),
      guardScript: join(data, 'missing.sh'),
      intervalSeconds: 3600,
      redirectProcessTmp: true,
    }, { execFileSync: () => plist })
    assert.equal(process.env.TMPDIR, adopted, '应把临时目录指到按前缀找回的那块盘')
    const files = await readdir(join(data, 'logs')).catch(() => [])
    assert.ok(files.some((name) => name.includes('memdisk-adopted')), '应记录接回事件')
    assert.ok(files.some((name) => name.includes('redirect-applied')), '重定向应当生效')
    for (const dispose of ctx.disposers) await dispose()
    assert.equal(process.env.TMPDIR, before, '卸载后还原')
  } finally {
    if (before === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = before
    await rm(data, { recursive: true, force: true })
    await rm(adopted, { recursive: true, force: true })
  }
})

test('apply 在 redirectProcessTmp=false 时不动环境变量', async () => {
  const mount = await mkdtemp(join(tmpdir(), 'tmpguard-mount-'))
  const data = await mkdtemp(join(tmpdir(), 'tmpguard-data-'))
  const before = process.env.TMPDIR
  try {
    const ctx = fakeContext()
    apply(ctx, {
      mount,
      reportDir: join(data, 'logs'),
      spillRoot: join(data, 'spill'),
      guardScript: join(data, 'missing.sh'),
      intervalSeconds: 3600,
      redirectProcessTmp: false,
    })
    assert.equal(process.env.TMPDIR, before)
    for (const dispose of ctx.disposers) await dispose()
  } finally {
    await rm(mount, { recursive: true, force: true })
    await rm(data, { recursive: true, force: true })
  }
})

test('apply 会给守护 conf 同步阈值（AI 关闭 → 阈值处落盘）', async () => {
  const mount = await mkdtemp(join(tmpdir(), 'tmpguard-mount-'))
  const data = await mkdtemp(join(tmpdir(), 'tmpguard-data-'))
  try {
    const script = join(data, 'tmpguard.sh')
    await writeFile(script, '#!/bin/bash\n', 'utf8')
    const conf = join(data, 'tmpguard.conf')
    await writeFile(conf, 'WARN_PCT=55\nCRIT_PCT=80\n', 'utf8')
    const ctx = fakeContext()
    apply(ctx, {
      mount,
      reportDir: join(data, 'logs'),
      spillRoot: join(data, 'spill'),
      guardScript: script,
      intervalSeconds: 3600,
      aiCleanup: false,
      aiCleanupThresholdPct: 92,
    })
    const { readFile } = await import('node:fs/promises')
    const text = await readFile(conf, 'utf8')
    assert.match(text, /WARN_PCT=100/)
    assert.match(text, /CRIT_PCT=92/)
    for (const dispose of ctx.disposers) await dispose()
  } finally {
    await rm(mount, { recursive: true, force: true })
    await rm(data, { recursive: true, force: true })
  }
})
