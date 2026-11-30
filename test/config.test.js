/**
 * 配置层与守护阈值的测试：确保默认值就是用户要的那套，且 volatile 现读。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig, parseModelChoice, formatModelChoice, clampThreshold, volatileValue } from '../src/host/config.js'
import { guardThresholds, rewriteConf, syncGuardThresholds } from '../src/host/guard-conf.js'

test('resolveConfig：空配置给的是"默认落盘 + 通知打开 + 阈值 90"', () => {
  const cfg = resolveConfig()
  assert.equal(cfg.aiCleanup, false, '默认不允许 AI 清理')
  assert.equal(cfg.aiCleanupThresholdPct, 90)
  assert.equal(cfg.aiCleanupModel, '')
  assert.equal(cfg.notifyOnCleanup, true, '默认推送通知')
  assert.equal(cfg.mount, '/Volumes/DSHTmp')
  assert.equal(cfg.intervalSeconds, 60)
  assert.equal(cfg.injectOnSurge, false, '激增注入默认关闭')
  assert.equal(cfg.surgeDeltaMb, 256)
  assert.equal(cfg.surgeCooldownMinutes, 10)
})

test('resolveConfig：激增注入的三个字段是 volatile，可现读', () => {
  let enabled = false
  const raw = {
    injectOnSurge: { get: () => enabled },
    surgeDeltaMb: { get: () => 512 },
    surgeCooldownMinutes: { get: () => 30 },
  }
  assert.equal(resolveConfig(raw).injectOnSurge, false)
  enabled = true
  const cfg = resolveConfig(raw)
  assert.equal(cfg.injectOnSurge, true)
  assert.equal(cfg.surgeDeltaMb, 512)
  assert.equal(cfg.surgeCooldownMinutes, 30)
})

test('resolveConfig：激增阈值与冷却有下限，非数字退回默认', () => {
  assert.equal(resolveConfig({ surgeDeltaMb: 1 }).surgeDeltaMb, 1, '阈值下限为 1')
  assert.equal(resolveConfig({ surgeCooldownMinutes: 0 }).surgeCooldownMinutes, 1)
  assert.equal(resolveConfig({ surgeDeltaMb: 'abc' }).surgeDeltaMb, 256)
  assert.equal(resolveConfig({ surgeCooldownMinutes: 'abc' }).surgeCooldownMinutes, 10)
})

test('resolveConfig：侧栏用量开关默认打开，且只有明确 false 才算关', () => {
  assert.equal(resolveConfig().sidebarUsage, true, '默认显示侧栏那一行')
  assert.equal(resolveConfig({ sidebarUsage: true }).sidebarUsage, true)
  assert.equal(resolveConfig({ sidebarUsage: false }).sidebarUsage, false)
  // 缺失 / undefined / 其它垃圾值都按默认打开，别因为一次读取失败就把整行弄没
  assert.equal(resolveConfig({ sidebarUsage: undefined }).sidebarUsage, true)
  assert.equal(resolveConfig({ sidebarUsage: 'no' }).sidebarUsage, true)
})

test('resolveConfig：侧栏用量开关是 volatile，改完立即生效', () => {
  let enabled = true
  const raw = { sidebarUsage: { get: () => enabled } }
  assert.equal(resolveConfig(raw).sidebarUsage, true)
  enabled = false
  assert.equal(resolveConfig(raw).sidebarUsage, false, '同一个 raw 再解析应看到新值')
})

test('resolveConfig：volatile 包装每轮现读，改值立即反映', () => {
  let live = false
  const raw = { aiCleanup: { get: () => live }, aiCleanupThresholdPct: { get: () => 75 } }
  assert.equal(resolveConfig(raw).aiCleanup, false)
  live = true
  assert.equal(resolveConfig(raw).aiCleanup, true, '同一个 raw 再解析应看到新值')
  assert.equal(resolveConfig(raw).aiCleanupThresholdPct, 75)
})

test('resolveConfig：volatile 读取抛错时退回默认值', () => {
  const raw = { aiCleanup: { get() { throw new Error('gone') } } }
  assert.equal(resolveConfig(raw).aiCleanup, false)
})

test('resolveConfig：阈值越界被夹到 50–99 并取整', () => {
  assert.equal(resolveConfig({ aiCleanupThresholdPct: 5 }).aiCleanupThresholdPct, 50)
  assert.equal(resolveConfig({ aiCleanupThresholdPct: 200 }).aiCleanupThresholdPct, 99)
  assert.equal(resolveConfig({ aiCleanupThresholdPct: 77.6 }).aiCleanupThresholdPct, 78)
  assert.equal(resolveConfig({ aiCleanupThresholdPct: 'abc' }).aiCleanupThresholdPct, 90)
})

test('resolveConfig：周期与收割时限有下限，越界夹到下限', () => {
  assert.equal(resolveConfig({ intervalSeconds: 1 }).intervalSeconds, 15)
  assert.equal(resolveConfig({ intervalSeconds: 120 }).intervalSeconds, 120)
  assert.equal(resolveConfig({ reapAgeMinutes: 0 }).reapAgeMinutes, 1)
  assert.equal(resolveConfig({ reapAgeMinutes: 'nope' }).reapAgeMinutes, 10, '非数字才退回默认')
})

test('parseModelChoice：只在第一个斜杠切分，模型 id 里的斜杠保留', () => {
  assert.deepEqual(parseModelChoice('qwenwork/deepseek-flash'), { provider: 'qwenwork', model: 'deepseek-flash' })
  assert.deepEqual(parseModelChoice('modelscope/Qwen/Qwen3.8-Flash-Next'), {
    provider: 'modelscope',
    model: 'Qwen/Qwen3.8-Flash-Next',
  })
})

test('parseModelChoice：空与残缺格式给 null（表示跟随当前选择）', () => {
  assert.equal(parseModelChoice(''), null)
  assert.equal(parseModelChoice('   '), null)
  assert.equal(parseModelChoice('仅provider'), null)
  assert.equal(parseModelChoice('/model'), null)
  assert.equal(parseModelChoice('provider/'), null)
  assert.equal(parseModelChoice(undefined), null)
})

test('formatModelChoice 与 parseModelChoice 互逆', () => {
  for (const text of ['a/b', 'qwenwork-intl/qwork-auto', 'x/Y/Z']) {
    assert.equal(formatModelChoice(parseModelChoice(text)), text)
  }
  assert.equal(formatModelChoice(null), '')
})

test('clampThreshold 只接受 50–99', () => {
  assert.equal(clampThreshold(50), 50)
  assert.equal(clampThreshold(99), 99)
  assert.equal(clampThreshold(49), 50)
  assert.equal(clampThreshold(100), 99)
})

test('volatileValue：字面量、引用、undefined 三种输入', () => {
  assert.equal(volatileValue(true, false), true)
  assert.equal(volatileValue({ get: () => 42 }, 0), 42)
  assert.equal(volatileValue(undefined, 'fallback'), 'fallback')
  assert.equal(volatileValue({ get: () => undefined }, 'fallback'), 'fallback')
})

test('guardThresholds：AI 开时守护退到阈值 +5 兜底', () => {
  assert.deepEqual(guardThresholds({ aiCleanup: true, aiCleanupThresholdPct: 90 }), { warn: 100, crit: 95 })
  assert.deepEqual(guardThresholds({ aiCleanup: true, aiCleanupThresholdPct: 98 }), { warn: 100, crit: 99 })
})

test('guardThresholds：AI 关时守护就在阈值处落盘', () => {
  assert.deepEqual(guardThresholds({ aiCleanup: false, aiCleanupThresholdPct: 90 }), { warn: 100, crit: 90 })
})

test('rewriteConf：只改数字，保留缩进与行尾注释', () => {
  const text = 'WARN_PCT=55        # 告警水位（%）\nCRIT_PCT=80        # 强制排水水位（%）\n'
  const step = rewriteConf(text, 'CRIT_PCT', 90)
  assert.equal(step.changed, true)
  assert.match(step.text, /CRIT_PCT=90 {8}# 强制排水水位（%）/)
  assert.match(step.text, /WARN_PCT=55/, '没点名的行必须原样保留')
})

test('rewriteConf：值没变时不改也不报变更', () => {
  const text = 'CRIT_PCT=90\n'
  const step = rewriteConf(text, 'CRIT_PCT', 90)
  assert.equal(step.changed, false)
  assert.equal(step.text, text)
})

test('rewriteConf：键不存在时原样返回', () => {
  const text = 'FOO=1\n'
  assert.deepEqual(rewriteConf(text, 'CRIT_PCT', 90), { text, changed: false })
})

test('syncGuardThresholds：真实 conf 文件被就地改写，且留一份首次备份', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmpguard-conf-'))
  try {
    const script = join(dir, 'tmpguard.sh')
    writeFileSync(script, '#!/bin/bash\n', 'utf8')
    const conf = join(dir, 'tmpguard.conf')
    const original = 'VOL_NAME="DSHTmp"\nWARN_PCT=55               # 告警\nCRIT_PCT=80               # 强制排水\n'
    writeFileSync(conf, original, 'utf8')

    const result = syncGuardThresholds({ guardScript: script }, { aiCleanup: false, aiCleanupThresholdPct: 90 })
    assert.equal(result.synced, true)
    assert.deepEqual(result.changed.sort(), ['CRIT_PCT=90', 'WARN_PCT=100'])
    const after = readFileSync(conf, 'utf8')
    assert.match(after, /WARN_PCT=100/)
    assert.match(after, /CRIT_PCT=90/)
    assert.match(after, /VOL_NAME="DSHTmp"/, '别的行不许动')
    assert.equal(readFileSync(`${conf}.bak-first-sync`, 'utf8'), original, '首次改写前留原样备份')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardThresholds：第二次同样的值不重复写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmpguard-conf-'))
  try {
    const script = join(dir, 'tmpguard.sh')
    writeFileSync(script, '', 'utf8')
    const conf = join(dir, 'tmpguard.conf')
    writeFileSync(conf, 'WARN_PCT=55\nCRIT_PCT=80\n', 'utf8')
    syncGuardThresholds({ guardScript: script }, { aiCleanup: true, aiCleanupThresholdPct: 90 })
    const before = readFileSync(conf, 'utf8')
    const again = syncGuardThresholds({ guardScript: script }, { aiCleanup: true, aiCleanupThresholdPct: 90 })
    assert.deepEqual(again.changed, [])
    assert.equal(readFileSync(conf, 'utf8'), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardThresholds：没装守护时安静跳过', () => {
  const result = syncGuardThresholds({ guardScript: '/nonexistent/path/tmpguard.sh' }, { aiCleanup: false, aiCleanupThresholdPct: 90 })
  assert.equal(result.synced, false)
  assert.equal(result.changed.length, 0)
  assert.equal(existsSync('/nonexistent/path/tmpguard.conf'), false)
})
