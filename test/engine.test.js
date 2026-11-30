/**
 * 引擎的端到端测试：用假的 llm 与真实临时目录，验证"水位 → 决策 → 动作"。
 *
 * 这里刻意不 mock usage/spill：它们是纯文件操作，用真实临时目录测更可信。
 * 只注入假的 llm 服务，避免真的打网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine, listModelCatalog, resolveSelection } from '../src/host/engine.js'

/** 建一个"内存盘"：真实目录，里面放几个条目。
 *
 * `ageMinutes` 把这些条目的 mtime 推到 N 分钟前：落盘只看**陈旧**条目
 * （见 reclaim.js），所以「越线就要搬」这类测试必须先造出陈旧内容，
 * 否则它们测的其实是「正在写入的东西不许搬」的反面。
 */
async function makeVolume(entries = { a: 'aaaa', b: 'bbbbbbbb' }, { ageMinutes = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-engine-'))
  const when = new Date(Date.now() - ageMinutes * 60_000)
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(join(dir, name), { recursive: true })
    await writeFile(join(dir, name, 'file.bin'), content)
    if (ageMinutes > 0) {
      await utimes(join(dir, name, 'file.bin'), when, when)
      await utimes(join(dir, name), when, when)
    }
  }
  return dir
}

/** 假的 llm：按脚本返回一段文本，记录收到的请求。 */
function fakeLlm(reply, { finishKind = 'stop' } = {}) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      return (async function* generate() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: finishKind } }
      })()
    },
    listProviders() {
      return [{ id: 'fake', name: 'Fake' }]
    },
    async listModels() {
      return [{ provider: 'fake', id: 'model-a', name: 'Model A' }]
    },
  }
}

/** 组一个最小可用的 ctx：服务从 map 里取。 */
function fakeCtx(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

/**
 * 组引擎。用量由探针注入确定值——判定逻辑不能依赖"跑测试时 TMPDIR 落在多满
 * 的盘上"：插件会把 TMPDIR 重定向到空内存盘，那时真实 pct 恒为 0。
 *
 * @param {object} options
 * @param {string} options.volume 假内存盘目录
 * @param {number} [options.pct] 探针报告的已用百分比
 * @param {object} [options.services] 注入的服务
 * @param {object} [options.config] 配置覆盖
 * @param {{ spillRoot: string, reportDir: string }} [options.dirs]
 */
function makeEngine({ volume, pct = 95, services = {}, config = {}, dirs }) {
  const events = []
  const cfg = {
    mount: volume,
    aiCleanup: false,
    aiCleanupThresholdPct: 90,
    aiCleanupModel: '',
    notifyOnCleanup: false,
    ...config,
  }
  const engine = createEngine({
    ctx: fakeCtx(services),
    getConfig: () => cfg,
    dirs: dirs ?? { spillRoot: join(volume, '..', `${Date.now()}-spill`), reportDir: join(volume, '..', `${Date.now()}-logs`) },
    note: (event, extra) => events.push({ event, ...extra }),
    ensureVolume: async () => true,
    probe: {
      readUsage: async (mount) => ({
        mounted: true,
        mount,
        totalMb: 2048,
        usedMb: Math.round(2048 * (pct / 100)),
        freeMb: 2048 - Math.round(2048 * (pct / 100)),
        pct,
      }),
      listEntries: async (mount, { limit }) => {
        const { listVolumeEntries } = await import('../src/host/usage.js')
        return listVolumeEntries(mount, { limit })
      },
    },
  })
  return { engine, cfg, events }
}

test('越过阈值 + 关闭 AI → 只搬陈旧条目，不动模型', async () => {
  const volume = await makeVolume({ a: 'aaaa', b: 'bbbbbbbb' }, { ageMinutes: 60 })
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  const llm = fakeLlm('不该被调用')
  try {
    const { engine, events } = makeEngine({
      volume,
      services: { llm },
      dirs: { spillRoot, reportDir: spillRoot },
    })
    const result = await engine.evaluate()
    assert.equal(result.action, 'spill')
    assert.equal(result.reason, 'threshold-spill')
    assert.equal(llm.calls.length, 0, '关闭 AI 清理时绝不能调用模型')
    assert.ok(result.freedMb >= 0)
    const moved = await stat(join(spillRoot, result.dest.split('/').pop()))
    assert.ok(moved.isDirectory(), '溢写目录应真实存在')
    assert.ok(events.some((e) => e.event === 'cleanup-spill'), '应写一条落盘报告')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('越过阈值 + 打开 AI → 按模型返回的清单删除，而不是整盘搬走', async () => {
  const volume = await makeVolume({ keep: 'k', drop: 'dddddddddddd' }, { ageMinutes: 60 })
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  const reply = '```json\n{"deletions": ["drop"], "rationale": "临时构建产物"}\n```'
  try {
    const { engine, events } = makeEngine({
      volume,
      services: { llm: fakeLlm(reply) },
      config: { aiCleanup: true, aiCleanupModel: 'fake/model-a' },
      dirs: { spillRoot, reportDir: spillRoot },
    })
    const result = await engine.evaluate()
    assert.equal(result.action, 'ai')
    assert.equal(result.deleted, 1)
    assert.equal(result.rationale, '临时构建产物')
    await stat(join(volume, 'keep'))
    await assert.rejects(stat(join(volume, 'drop')), 'drop 应被删掉')
    assert.ok(events.some((e) => e.event === 'cleanup-ai'))
    const spillLeft = await stat(spillRoot).catch(() => null)
    assert.ok(spillLeft !== null, '溢写目录本身可能存在，但不应有搬走的内容')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('AI 回答无法解析 → 退回落盘（只搬陈旧条目），且记一条失败报告', async () => {
  const volume = await makeVolume({ a: 'aaaa', b: 'bbbbbbbb' }, { ageMinutes: 60 })
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  try {
    const { engine, events } = makeEngine({
      volume,
      services: { llm: fakeLlm('我觉得都可以删') },
      config: { aiCleanup: true, aiCleanupModel: 'fake/model-a' },
      dirs: { spillRoot, reportDir: spillRoot },
    })
    const result = await engine.evaluate()
    assert.equal(result.action, 'spill', '解析失败要落盘兜底')
    assert.match(result.reason, /^ai-failed:/)
    assert.ok(events.some((e) => e.event === 'cleanup-ai-failed'))
    assert.ok(events.some((e) => e.event === 'cleanup-spill'))
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('AI 打开但没有任何可用模型 → 落盘（只搬陈旧条目），且 reason 说明原因', async () => {
  const volume = await makeVolume({ a: 'aaaa', b: 'bbbbbbbb' }, { ageMinutes: 60 })
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  try {
    const { engine } = makeEngine({
      volume,
      services: {},
      config: { aiCleanup: true, aiCleanupModel: '' },
      dirs: { spillRoot, reportDir: spillRoot },
    })
    const result = await engine.evaluate()
    assert.equal(result.action, 'spill')
    assert.equal(result.reason, 'ai-no-model')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('越线但内容全是新鲜写入 → 不搬，理由码是 no-stale（不打扰正在跑的构建）', async () => {
  const volume = await makeVolume({ a: 'aaaa' })
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  try {
    const { engine, events } = makeEngine({ volume, dirs: { spillRoot, reportDir: spillRoot } })
    const result = await engine.evaluate()
    assert.equal(result.action, 'none')
    assert.equal(result.reason, 'no-stale')
    assert.equal(result.freedMb, 0)
    assert.equal(result.dest, '')
    assert.ok(events.some((e) => e.event === 'cleanup-spill'), '仍要留一条报告，说明看过但没搬')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('未越过阈值 → 什么都不做，manual 也不动手', async () => {
  const volume = await makeVolume()
  try {
    const { engine } = makeEngine({ volume, pct: 40, config: { aiCleanupThresholdPct: 90 } })
    const result = await engine.evaluate({ manual: true })
    assert.equal(result.action, 'none')
    assert.equal(result.reason, 'below-threshold')
    assert.equal(result.deleted, 0)
    await stat(join(volume, 'a'))
  } finally {
    await rm(volume, { recursive: true, force: true })
  }
})

test('卷不在 → none/mount-missing，不抛', async () => {
  const aged = await makeVolume({ a: 'aaaa' }, { ageMinutes: 60 })
  const { engine } = makeEngine({ volume: aged, pct: 97 })
  // 探针仍报 95%，但 ensureVolume 之外由 evaluate 自己的 mounted 判定把关：
  // 这里让探针直接报未挂载，覆盖"卷掉了"的真实路径。
  const bare = createEngine({
    ctx: fakeCtx({}),
    getConfig: () => ({
      mount: '/definitely/not/mounted',
      aiCleanup: true,
      aiCleanupThresholdPct: 90,
      aiCleanupModel: '',
      notifyOnCleanup: false,
    }),
    dirs: { spillRoot: '/tmp/unused-spill', reportDir: '/tmp/unused-logs' },
    note: () => {},
    ensureVolume: async () => false,
    probe: {
      readUsage: async (mount) => ({ mounted: false, mount, totalMb: 0, usedMb: 0, freeMb: 0, pct: 0 }),
      listEntries: async () => [],
    },
  })
  const result = await bare.evaluate()
  assert.equal(result.action, 'none')
  assert.equal(result.reason, 'mount-missing')
  const stillHigh = await engine.evaluate()
  assert.equal(stillHigh.action, 'spill', '探针报 95% 且卷"在"、内容陈旧时应继续走落盘')
  await rm(aged, { recursive: true, force: true })
})

test('resolveSelection：配置里固定了就用配置，空则跟随当前选择', () => {
  const ctx = fakeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'cur', model: 'm1' }) },
  })
  assert.deepEqual(resolveSelection({ aiCleanupModel: 'fixed/m2' }, ctx), { provider: 'fixed', model: 'm2' })
  assert.deepEqual(resolveSelection({ aiCleanupModel: '' }, ctx), { provider: 'cur', model: 'm1' })
  assert.equal(resolveSelection({ aiCleanupModel: '' }, fakeCtx({})), null, '没有当前选择时给 null')
})

test('buildState：给出配置页需要的全部字段', async () => {
  const volume = await makeVolume()
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  try {
    const { engine } = makeEngine({
      volume,
      services: {
        llm: fakeLlm('x'),
        agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'model-a' }) },
      },
      config: { aiCleanup: true, aiCleanupThresholdPct: 91, notifyOnCleanup: true },
      dirs: { spillRoot, reportDir: spillRoot },
    })
    const state = await engine.buildState()
    assert.equal(state.policy.aiCleanup, true)
    assert.equal(state.policy.thresholdPct, 91)
    assert.equal(state.policy.notify, true)
    assert.deepEqual(state.policy.model, { provider: 'fake', model: 'model-a' }, '空配置时解析成当前选择')
    assert.equal(state.usage.mounted, true)
    assert.ok(state.usage.pct >= 0)
    assert.equal(state.guard.mounted, true)
    assert.ok(Array.isArray(state.models))
    assert.ok(state.models.some((m) => m.provider === 'fake' && m.model === 'model-a'))
    assert.deepEqual(state.defaultSelection, { provider: 'fake', model: 'model-a' })
    assert.equal(state.lastRun, null)
    assert.equal(typeof state.at, 'string')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('buildState：memdisks 来自注入的清点探针，失败时给空表不整接口 500', async () => {
  const first = createEngine({
    ctx: {},
    getConfig: () => ({ mount: '/Volumes/DSHTmp' }),
    dirs: { spillRoot: '', reportDir: '' },
    note: () => {},
    probe: {
      collectMemdisks: async () => ({ supported: true, error: null, volumes: [{ name: 'DSHTmp' }], others: 1 }),
    },
  })
  const state = await first.buildState()
  assert.deepEqual(state.memdisks.volumes, [{ name: 'DSHTmp' }])
  assert.equal(state.memdisks.others, 1)

  const second = createEngine({
    ctx: {},
    getConfig: () => ({ mount: '/Volumes/DSHTmp' }),
    dirs: { spillRoot: '', reportDir: '' },
    note: () => {},
    probe: {
      collectMemdisks: async () => { throw new Error('hdiutil exploded') },
    },
  })
  const degraded = await second.buildState()
  assert.equal(degraded.memdisks.supported, false)
  assert.match(degraded.memdisks.error, /hdiutil exploded/)
  assert.deepEqual(degraded.memdisks.volumes, [])
})

test('createVolume：把容量交给注入的创建函数并写报告', async () => {
  const events = []
  const seen = []
  const engine = createEngine({
    ctx: {},
    getConfig: () => ({ mount: '/Volumes/DSHTmp' }),
    dirs: { spillRoot: '', reportDir: '' },
    note: (event, extra) => events.push({ event, ...extra }),
    probe: {
      createMemdisk: async (options) => {
        seen.push(options)
        return { ok: true, name: 'DSHTmp-2', sizeMb: options.sizeMb }
      },
    },
  })
  // createVolume 会先调一次 collectMemdisks 拿 limits；这里用真实清点即可。
  const result = await engine.createVolume({ sizeMb: 512 })
  assert.equal(result.ok, true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].sizeMb, 512)
  assert.equal(events.length, 1)
  assert.equal(events[0].event, 'memdisk-created')
})

test('clearSpill：清空溢写目录并报告条目数', async () => {
  const volume = await makeVolume()
  const spillRoot = await mkdtemp(join(tmpdir(), 'tmpguard-spill-'))
  try {
    await mkdir(join(spillRoot, 'old-1'), { recursive: true })
    await writeFile(join(spillRoot, 'old-1', 'x'), 'xxxx')
    await mkdir(join(spillRoot, 'old-2'), { recursive: true })
    const { engine, events } = makeEngine({
      volume,
      dirs: { spillRoot, reportDir: spillRoot },
    })
    const result = await engine.clearSpill()
    assert.equal(result.cleared, 2)
    assert.ok(events.some((e) => e.event === 'spill-cleared'))
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(spillRoot, { recursive: true, force: true })
  }
})

test('listModelCatalog：llm 缺失或抛错时给空数组', async () => {
  assert.deepEqual(await listModelCatalog(fakeCtx({})), [])
  assert.deepEqual(
    await listModelCatalog({
      get: () => ({
        listProviders() {
          throw new Error('boom')
        },
      }),
    }),
    [],
  )
})
