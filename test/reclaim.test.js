/**
 * 回收策略的测试：什么时候从内存盘搬走哪些条目。
 *
 * 这一层是纯函数（零 IO），所以断言的是「选中了谁、没选中谁」和原因码，
 * 不碰真实内存盘、不算 du 的取整。
 *
 * 三个必须钉住的边界（都有真实事故背景，见 DECISIONS 与 LESSONS）：
 *   1. **新鲜条目永不被选中**——正在跑的构建/测试把它当成自己的目录，
 *      搬走会让它后续 open() 全部 ENOENT（实测 94 次写里 60 次失败）。
 *   2. **越线不再等空闲**——等空闲在持续写入时等价于永不动作，卷会一直涨到
 *      ENOSPC，测试直接红（实测 96MB 卷写入 9.4 秒后第 46 个文件失败）。
 *   3. **没有超龄条目可搬时要说出来**——静默等待会让「写满」看起来像随机故障。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { planDrain, planReap, planSpillPrune, staleEntries } from '../src/host/reclaim.js'

/** 造一个条目；ageMinutes 缺省表示读不到年龄。 */
function entry(name, ageMinutes, mb = 1) {
  const item = { name, mb }
  if (ageMinutes !== undefined) item.ageMinutes = ageMinutes
  return item
}

test('staleEntries：按年龄过线才算陈旧，读不到年龄一律当新鲜', () => {
  const entries = [
    entry('a-old', 31),
    entry('b-exact', 30),
    entry('c-young', 29),
    entry('d-unknown', undefined),
    entry('e-zero', 0),
  ]
  const got = staleEntries(entries, { ageMinutes: 30 }).map((item) => item.name)
  assert.deepEqual(got, ['a-old', 'b-exact'])
})

test('staleEntries：非法年龄（负数 / NaN / 字符串）都不选中', () => {
  const entries = [
    { name: 'neg', ageMinutes: -5 },
    { name: 'nan', ageMinutes: Number.NaN },
    { name: 'str', ageMinutes: '99' },
    { name: 'ok', ageMinutes: 45 },
  ]
  assert.deepEqual(staleEntries(entries, { ageMinutes: 30 }).map((i) => i.name), ['ok'])
})

test('planDrain：没到告警线不动作，理由码是 below-warn', () => {
  const plan = planDrain({ pct: 40, critPct: 85, warnPct: 55, idle: true, stale: [entry('a', 90)] })
  assert.equal(plan.action, 'none')
  assert.equal(plan.reason, 'below-warn')
  assert.deepEqual(plan.names, [])
})

test('planDrain：越线但正在写入时，仍然搬走超龄条目（不再等空闲）', () => {
  const stale = [entry('a', 90), entry('b', 61)]
  const plan = planDrain({ pct: 92, critPct: 85, warnPct: 55, idle: false, stale })
  assert.equal(plan.action, 'drain')
  assert.equal(plan.reason, 'critical')
  assert.deepEqual(plan.names, ['a', 'b'])
})

test('planDrain：告警线与强制线之间、且正在写入，不动作（留给写完）', () => {
  const plan = planDrain({ pct: 70, critPct: 85, warnPct: 55, idle: false, stale: [entry('a', 90)] })
  assert.equal(plan.action, 'none')
  assert.equal(plan.reason, 'warn-busy')
})

test('planDrain：告警线与强制线之间、且已空闲，搬走超龄条目', () => {
  const plan = planDrain({ pct: 70, critPct: 85, warnPct: 55, idle: true, stale: [entry('a', 90)] })
  assert.equal(plan.action, 'drain')
  assert.equal(plan.reason, 'warn-idle')
  assert.deepEqual(plan.names, ['a'])
})

test('planDrain：越线但一个超龄条目都没有时，明确报 no-stale 而不是静默等待', () => {
  const plan = planDrain({ pct: 99, critPct: 85, warnPct: 55, idle: false, stale: [] })
  assert.equal(plan.action, 'none')
  assert.equal(plan.reason, 'no-stale')
  assert.deepEqual(plan.names, [])
})

test('planReap：陈旧条目攒够一批才动手，低于门槛不动', () => {
  const few = [entry('a', 90), entry('b', 90)]
  assert.equal(planReap({ stale: few, minCount: 3 }).action, 'none')

  const many = [entry('a', 90), entry('b', 90), entry('c', 90)]
  const plan = planReap({ stale: many, minCount: 3 })
  assert.equal(plan.action, 'reap')
  assert.deepEqual(plan.names, ['a', 'b', 'c'])
})

test('planReap：没有陈旧条目时什么都不做', () => {
  const plan = planReap({ stale: [], minCount: 1 })
  assert.equal(plan.action, 'none')
  assert.deepEqual(plan.names, [])
})

test('planSpillPrune：过期的溢出目录要删，未过期的不动', () => {
  const spill = [
    { name: 'd-old', ttlDays: 9, mb: 10 },
    { name: 'd-new', ttlDays: 1, mb: 10 },
  ]
  const plan = planSpillPrune({ spill, maxMb: 4096, ttlDays: 7 })
  assert.deepEqual(plan.remove, ['d-old'])
  assert.equal(plan.reason, 'ttl')
})

test('planSpillPrune：总量超上限时按最旧优先删到上限以内', () => {
  const spill = [
    { name: 'a', ttlDays: 1, mb: 100 },
    { name: 'b', ttlDays: 2, mb: 100 },
    { name: 'c', ttlDays: 3, mb: 100 },
    { name: 'd', ttlDays: 4, mb: 100 },
  ]
  const plan = planSpillPrune({ spill, maxMb: 250, ttlDays: 30 })
  assert.deepEqual(plan.remove, ['d', 'c'])
  assert.equal(plan.reason, 'size')
})

test('planSpillPrune：既没过期也没超限时不动，删空的输入也不炸', () => {
  assert.deepEqual(planSpillPrune({ spill: [], maxMb: 10, ttlDays: 7 }).remove, [])
  const plan = planSpillPrune({ spill: [{ name: 'x', ttlDays: 1, mb: 1 }], maxMb: 10, ttlDays: 7 })
  assert.deepEqual(plan.remove, [])
  assert.equal(plan.action, 'none')
})
