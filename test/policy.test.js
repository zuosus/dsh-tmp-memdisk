/**
 * policy.js 的行为测试：水位判决、提示词构造、模型回答解析。
 *
 * 这三个函数都是纯函数，不需要任何 IO 替身，`node --test test/policy.test.js` 直接跑。
 * 断言只校验必须出现的关键片段（数字、条目名、原因码），不锁死整段文案，
 * 免得以后调整措辞就红一片。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { ENTRY_LIMIT, THRESHOLD } from '../src/host/contract.js'
import { buildPrompt, decideAction, parseReply } from '../src/host/policy.js'

// ---------------------------------------------------------------- decideAction

test('decideAction：未挂载时什么都不做', () => {
  assert.deepEqual(decideAction({ pct: 99, aiCleanup: true, thresholdPct: 90, mounted: false }), {
    action: 'none',
    reason: 'mount-missing',
  })
})

test('decideAction：mounted 缺失也按未挂载处理', () => {
  assert.deepEqual(decideAction({ pct: 99, aiCleanup: false, thresholdPct: 90 }), {
    action: 'none',
    reason: 'mount-missing',
  })
})

test('decideAction：未挂载优先于"要 AI 清理"', () => {
  const result = decideAction({ pct: 100, aiCleanup: true, thresholdPct: 90, mounted: false })
  assert.equal(result.action, 'none')
  assert.equal(result.reason, 'mount-missing')
})

test('decideAction：低于阈值什么都不做', () => {
  assert.deepEqual(decideAction({ pct: 89, aiCleanup: true, thresholdPct: 90, mounted: true }), {
    action: 'none',
    reason: 'below-threshold',
  })
})

test('decideAction：pct 恰等于阈值算"达到"，会触发', () => {
  assert.deepEqual(decideAction({ pct: 90, aiCleanup: false, thresholdPct: 90, mounted: true }), {
    action: 'spill',
    reason: 'threshold-spill',
  })
  assert.deepEqual(decideAction({ pct: 90, aiCleanup: true, thresholdPct: 90, mounted: true }), {
    action: 'ai',
    reason: 'threshold-ai',
  })
})

test('decideAction：用户选了要 AI，就走 AI', () => {
  assert.deepEqual(decideAction({ pct: 96, aiCleanup: true, thresholdPct: 90, mounted: true }), {
    action: 'ai',
    reason: 'threshold-ai',
  })
})

test('decideAction：用户不要 AI，就落盘', () => {
  assert.deepEqual(decideAction({ pct: 96, aiCleanup: false, thresholdPct: 90, mounted: true }), {
    action: 'spill',
    reason: 'threshold-spill',
  })
  // aiCleanup 不是真正的 true 时一律按"不要"处理，绝不能误调到模型
  assert.equal(decideAction({ pct: 96, aiCleanup: 'yes', thresholdPct: 90, mounted: true }).action, 'spill')
})

test('decideAction：pct 不是数字时按 0 处理，不触发', () => {
  for (const pct of [undefined, null, NaN, 'n/a', {}]) {
    assert.deepEqual(decideAction({ pct, aiCleanup: true, thresholdPct: 90, mounted: true }), {
      action: 'none',
      reason: 'below-threshold',
    })
  }
})

test('decideAction：越界阈值被夹回 50–99', () => {
  // 200 夹到 99：pct 99 仍算达到
  assert.equal(decideAction({ pct: 99, aiCleanup: true, thresholdPct: 200, mounted: true }).action, 'ai')
  // 10 夹到 50：pct 40 低于阈值
  assert.equal(
    decideAction({ pct: 40, aiCleanup: true, thresholdPct: 10, mounted: true }).reason,
    'below-threshold',
  )
  // 非数字阈值回落到默认值（THRESHOLD.default）
  assert.equal(
    decideAction({ pct: THRESHOLD.default, aiCleanup: true, thresholdPct: 'x', mounted: true }).action,
    'ai',
  )
})

// ----------------------------------------------------------------- buildPrompt

const usage = { mounted: true, mount: '/Volumes/DSHTmp', totalMb: 8192, usedMb: 7600, freeMb: 592, pct: 93 }

const entries = [
  { name: 'dsh-tmp-alpha', path: '/Volumes/DSHTmp/dsh-tmp-alpha', mb: 40, ageMinutes: 3 },
  { name: 'dsh-tmp-bravo', path: '/Volumes/DSHTmp/dsh-tmp-bravo', mb: 900, ageMinutes: 120 },
  { name: 'dsh-tmp-charlie', path: '/Volumes/DSHTmp/dsh-tmp-charlie', mb: 12, ageMinutes: 8 },
]

test('buildPrompt：给出总量、已用、百分比、阈值、条目与删除上限', () => {
  const prompt = buildPrompt({ usage, entries, maxDeletions: 13 })
  assert.equal(typeof prompt, 'string')
  assert.ok(prompt.length > 0, '提示词不能为空')
  assert.ok(prompt.includes('8192'), '缺总量')
  assert.ok(prompt.includes('7600'), '缺已用')
  assert.ok(prompt.includes('93'), '缺百分比')
  assert.ok(prompt.includes(String(THRESHOLD.default)), '缺阈值')
  assert.ok(prompt.includes('13'), '缺删除上限')
  assert.ok(prompt.includes('deletions'), '缺 deletions 字段说明')
  for (const entry of entries) {
    assert.ok(prompt.includes(entry.name), `缺条目 ${entry.name}`)
  }
  // 最后修改距今的分钟数也要写出来，模型才能判断谁还在被写
  assert.ok(prompt.includes('120'), '缺最后修改分钟数')
})

test('buildPrompt：说明这是内存盘临时文件，并提醒别删正在写入的条目', () => {
  const prompt = buildPrompt({ usage, entries, maxDeletions: 5 })
  assert.ok(prompt.includes('内存盘'), '没说明这是内存盘')
  assert.ok(prompt.includes('正在'), '没提醒正在写入的条目')
})

test('buildPrompt：可以显式指定阈值', () => {
  const prompt = buildPrompt({ usage, entries, maxDeletions: 5, thresholdPct: 77 })
  assert.ok(prompt.includes('77'), '显式阈值没生效')
})

test('buildPrompt：条目按体积降序，且只取前 ENTRY_LIMIT 个', () => {
  const many = Array.from({ length: ENTRY_LIMIT + 5 }, (_, index) => ({
    name: `entry-${index}`,
    path: `/Volumes/DSHTmp/entry-${index}`,
    mb: index + 1, // entry-0 最小，最后一个最大
    ageMinutes: 30,
  }))
  const prompt = buildPrompt({ usage, entries: many, maxDeletions: 3 })
  const biggest = ENTRY_LIMIT + 4
  assert.ok(prompt.includes(`entry-${biggest}`), '缺最大的条目')
  assert.ok(!prompt.includes('entry-0'), '超出 ENTRY_LIMIT 的小条目不该出现')
  // 降序：最大的在前，次大的在后
  assert.ok(prompt.indexOf(`entry-${biggest}`) < prompt.indexOf(`entry-${biggest - 1}`), '条目没按体积降序')
})

test('buildPrompt：条目为空也能生成，并说明没有可删项', () => {
  const prompt = buildPrompt({ usage, entries: [], maxDeletions: 10 })
  assert.equal(typeof prompt, 'string')
  assert.ok(prompt.length > 0)
  assert.ok(prompt.includes('没有可删'), '空清单没说明没有可删项')
  assert.ok(prompt.includes('deletions'), '空清单也仍要说明输出格式')
  assert.ok(prompt.includes('10'))
})

test('buildPrompt：usage 缺失时不抛错', () => {
  const prompt = buildPrompt({ usage: null, entries: [], maxDeletions: 0 })
  assert.equal(typeof prompt, 'string')
  assert.ok(prompt.length > 0)
})

test('buildPrompt：条目字段缺失时写"未知"，不出现 NaN / undefined', () => {
  const prompt = buildPrompt({ usage, entries: [{ name: 'x-only-name', mb: 1 }], maxDeletions: 2 })
  assert.ok(prompt.includes('x-only-name'))
  assert.ok(!prompt.includes('NaN'), '提示词里出现了 NaN')
  assert.ok(!prompt.includes('undefined'), '提示词里出现了 undefined')
})

// ------------------------------------------------------------------ parseReply

const allowed = ['dsh-out-1', 'dsh-out-2', 'dsh-worker-3']

test('parseReply：正常回答', () => {
  const text = '{"deletions": ["dsh-out-1", "dsh-worker-3"], "rationale": "两个都超龄了"}'
  assert.deepEqual(parseReply(text, { allowedNames: allowed, maxDeletions: 10 }), {
    deletions: ['dsh-out-1', 'dsh-worker-3'],
    rationale: '两个都超龄了',
  })
})

test('parseReply：容忍 ```json 围栏', () => {
  const text = '```json\n{"deletions": ["dsh-out-2"], "rationale": "ok"}\n```'
  assert.deepEqual(parseReply(text, { allowedNames: allowed, maxDeletions: 10 }).deletions, ['dsh-out-2'])
})

test('parseReply：容忍前后夹带解释文字', () => {
  const text =
    '我看了一下，下面这两个可以删：\n{"deletions": ["dsh-out-1", "dsh-out-2"], "rationale": "r"}\n请你确认。'
  assert.deepEqual(parseReply(text, { allowedNames: allowed, maxDeletions: 10 }).deletions, [
    'dsh-out-1',
    'dsh-out-2',
  ])
})

test('parseReply：过滤不在清单里的名字', () => {
  const text = '{"deletions": ["dsh-out-1", "/etc/passwd", "../escape", "imaginary"], "rationale": "r"}'
  assert.deepEqual(parseReply(text, { allowedNames: allowed, maxDeletions: 10 }).deletions, ['dsh-out-1'])
})

test('parseReply：重复名字去重，并保持原顺序', () => {
  const text = '{"deletions": ["dsh-out-2", "dsh-out-1", "dsh-out-2"], "rationale": "r"}'
  assert.deepEqual(parseReply(text, { allowedNames: allowed, maxDeletions: 10 }).deletions, [
    'dsh-out-2',
    'dsh-out-1',
  ])
})

test('parseReply：超过 maxDeletions 截断', () => {
  const text = '{"deletions": ["dsh-out-1", "dsh-out-2", "dsh-worker-3"], "rationale": "r"}'
  assert.deepEqual(parseReply(text, { allowedNames: allowed, maxDeletions: 2 }).deletions, [
    'dsh-out-1',
    'dsh-out-2',
  ])
})

test('parseReply：省略 maxDeletions 时用契约里的上限', () => {
  const text = '{"deletions": ["dsh-out-1"], "rationale": "r"}'
  assert.deepEqual(parseReply(text, { allowedNames: allowed }).deletions, ['dsh-out-1'])
})

test('parseReply：rationale 不是字符串时给空串', () => {
  assert.equal(parseReply('{"deletions": ["dsh-out-1"], "rationale": 42}', {
    allowedNames: allowed,
    maxDeletions: 5,
  }).rationale, '')
  assert.equal(parseReply('{"deletions": ["dsh-out-1"]}', { allowedNames: allowed, maxDeletions: 5 }).rationale, '')
})

test('parseReply：没有 JSON 时抛 no-json', () => {
  for (const text of ['抱歉，我无法判断。', '', null, undefined]) {
    assert.throws(() => parseReply(text, { allowedNames: allowed, maxDeletions: 5 }), /no-json/)
  }
})

test('parseReply：JSON 语法坏了也抛 no-json', () => {
  assert.throws(
    () => parseReply('{"deletions": ["dsh-out-1",]}', { allowedNames: allowed, maxDeletions: 5 }),
    /no-json/,
  )
})

test('parseReply：形状不对时抛 bad-shape', () => {
  const broken = [
    '{"deletions": "dsh-out-1"}',
    '{"deletions": [1, 2]}',
    '{"deletions": [null]}',
    '{"rationale": "没有 deletions 字段"}',
    '{"deletions": {"a": 1}}',
  ]
  for (const text of broken) {
    assert.throws(() => parseReply(text, { allowedNames: allowed, maxDeletions: 5 }), /bad-shape/)
  }
})

test('parseReply：过滤后为空时抛 empty', () => {
  for (const text of ['{"deletions": []}', '{"deletions": ["not-in-list"]}']) {
    assert.throws(() => parseReply(text, { allowedNames: allowed, maxDeletions: 5 }), /empty/)
  }
  assert.throws(() => parseReply('{"deletions": ["a"]}', { allowedNames: [], maxDeletions: 5 }), /empty/)
})
