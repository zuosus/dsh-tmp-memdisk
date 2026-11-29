/**
 * 容量激增检测：只看增量，不看绝对水位；带冷却与开关。
 * 先写测试定义行为，实现随后。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSurgeDetector } from '../src/host/surge.js'

test('首次采样没有基线，不算激增', () => {
  const detector = createSurgeDetector({ deltaMb: 100 })
  const result = detector.observe({ usedMb: 512, at: 1000 })
  assert.equal(result.surge, false)
  assert.equal(result.reason, 'baseline')
})

test('增量达到阈值算激增，并返回可注入的详情', () => {
  const detector = createSurgeDetector({ deltaMb: 100 })
  detector.observe({ usedMb: 200, at: 1000 })
  const result = detector.observe({ usedMb: 300, at: 1060 })
  assert.equal(result.surge, true)
  assert.equal(result.deltaMb, 100)
  assert.equal(result.usedMb, 300)
})

test('增量恰好等于阈值算激增；低于阈值不算', () => {
  const exact = createSurgeDetector({ deltaMb: 100 })
  exact.observe({ usedMb: 200, at: 0 })
  assert.equal(exact.observe({ usedMb: 300, at: 10 }).surge, true, '等于阈值应触发')

  const below = createSurgeDetector({ deltaMb: 100 })
  below.observe({ usedMb: 200, at: 0 })
  assert.equal(below.observe({ usedMb: 299, at: 10 }).surge, false, '低于阈值不触发')
})

test('用量下降会更新基线，不会因为先前峰值而误判', () => {
  const detector = createSurgeDetector({ deltaMb: 100 })
  detector.observe({ usedMb: 500, at: 0 })
  assert.equal(detector.observe({ usedMb: 120, at: 10 }).surge, false, '下降不算激增')
  assert.equal(detector.observe({ usedMb: 200, at: 20 }).surge, false, '新基线上涨 80 未达阈值')
})

test('冷却期内再次激增不重复触发，冷却结束后恢复', () => {
  const min = 60_000
  const detector = createSurgeDetector({ deltaMb: 100, cooldownMinutes: 10 })
  detector.observe({ usedMb: 100, at: 0 })
  assert.equal(detector.observe({ usedMb: 250, at: 1 * min }).surge, true, '第一次触发')
  detector.observe({ usedMb: 100, at: 2 * min })
  assert.equal(detector.observe({ usedMb: 250, at: 3 * min }).surge, false, '冷却期内不重复')
  detector.observe({ usedMb: 100, at: 10 * min })
  assert.equal(detector.observe({ usedMb: 250, at: 11 * min }).surge, true, '10 分钟后恢复')
})

test('关闭开关时始终不触发，也不更新冷却', () => {
  const detector = createSurgeDetector({ deltaMb: 100, enabled: false })
  detector.observe({ usedMb: 100, at: 0 })
  assert.equal(detector.observe({ usedMb: 500, at: 60 }).surge, false)
  assert.equal(detector.observe({ usedMb: 900, at: 120 }).surge, false)
})

test('无效配置退回合理默认：非正数阈值不触发，缺失时间用当前时间', () => {
  const detector = createSurgeDetector({ deltaMb: 0 })
  detector.observe({ usedMb: 100 })
  assert.equal(detector.observe({ usedMb: 999 }).surge, false, '阈值 <= 0 不触发')
  assert.doesNotThrow(() => detector.observe({ usedMb: 1000 }))
})
