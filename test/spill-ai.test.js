/**
 * 「手动用模型清理已落盘临时文件」的测试。
 *
 * 覆盖四段：清单（usage）、提示词（policy）、删除（spill）与编排（engine）。
 * 全部在临时目录里构造假溢出目录，不碰真实磁盘；模型用 async generator 扮演。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ENTRY_LIMIT, PROTECTED_NAMES } from '../src/host/contract.js'
import { buildSpillPrompt } from '../src/host/policy.js'
import { executeSpillDeletions } from '../src/host/spill.js'
import { listSpillEntries } from '../src/host/usage.js'
import { requestCleanupPlan } from '../src/host/ai.js'
import { createEngine } from '../src/host/engine.js'

const BUCKET = '2026-11-28T18-19-45-129Z-plugin'

async function scratch(label) {
  return mkdtemp(join(tmpdir(), `tmpguard-${label}-`))
}

async function fill(path, mb) {
  await writeFile(path, Buffer.alloc(mb * 1024 * 1024, 0x62))
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 假 llm：按脚本回一段文本，并记录收到的请求。 */
function fakeLlm(reply, { finishKind = 'stop' } = {}) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      return (async function* generate() {
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: finishKind } }
      })()
    },
  }
}

function fakeCtx(services = {}) {
  return { get: (name) => services[name] }
}

/** 组一个带真实溢出目录的引擎。 */
function makeEngine({ volume, spillRoot, services = {}, config = {} }) {
  const events = []
  const cfg = {
    mount: volume,
    aiCleanup: false,
    aiCleanupThresholdPct: 90,
    aiCleanupModel: 'fake/model-a',
    notifyOnCleanup: false,
    ...config,
  }
  const engine = createEngine({
    ctx: fakeCtx(services),
    getConfig: () => cfg,
    dirs: { spillRoot, reportDir: join(spillRoot, '..', 'logs') },
    note: (event, extra) => events.push({ event, ...extra }),
    ensureVolume: async () => true,
  })
  return { engine, events }
}

test('listSpillEntries：跨桶列出一级条目、体积与年龄，跳过保护名', async () => {
  const root = await scratch('spill-ai-list')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'dsh-site-submit-out-1'), { recursive: true })
    await fill(join(bucket, 'dsh-site-submit-out-1', 'a.bin'), 2)
    await mkdir(join(bucket, 'dsh-site-submit-worker-1'), { recursive: true })
    await fill(join(bucket, 'dsh-site-submit-worker-1', 'b.bin'), 1)
    const protectedName = PROTECTED_NAMES[0]
    await mkdir(join(bucket, protectedName))
    await fill(join(bucket, protectedName, 'noise.bin'), 2)
    const old = new Date(Date.now() - 120 * 60_000)
    await utimes(join(bucket, 'dsh-site-submit-out-1'), old, old)

    const entries = await listSpillEntries(root, { limit: 10 })
    const names = entries.map((entry) => entry.name)

    assert.deepEqual(names.sort(), [
      `${BUCKET}/dsh-site-submit-out-1`,
      `${BUCKET}/dsh-site-submit-worker-1`,
    ])
    assert.ok(!names.some((name) => name.includes(protectedName)), '保护名不应出现')
    const out = entries.find((entry) => entry.name.endsWith('out-1'))
    assert.equal(out.bucket, BUCKET)
    assert.equal(out.child, 'dsh-site-submit-out-1')
    assert.ok(out.mb >= 2, `体积应至少 2MB: ${out.mb}`)
    assert.ok(out.ageMinutes >= 119, `年龄应约 120 分钟: ${out.ageMinutes}`)
    assert.equal(out.path, join(bucket, 'dsh-site-submit-out-1'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('listSpillEntries：最旧的先出现、limit 生效、空目录不抛', async () => {
  const root = await scratch('spill-ai-limit')
  try {
    const bucket = join(root, BUCKET)
    for (let index = 0; index < ENTRY_LIMIT + 3; index += 1) {
      const name = `entry-${String(index).padStart(2, '0')}`
      await mkdir(join(bucket, name), { recursive: true })
      await writeFile(join(bucket, name, 'x.txt'), 'x')
      const old = new Date(Date.now() - index * 60_000)
      await utimes(join(bucket, name), old, old)
    }
    const limited = await listSpillEntries(root, { limit: 5 })
    assert.equal(limited.length, 5)
    // entry-42 是最早修改的（距现在最久），应排在最前
    assert.equal(limited[0].child, 'entry-42', '最旧的应排在最前')
    const byDefault = await listSpillEntries(root)
    assert.equal(byDefault.length, ENTRY_LIMIT)
    assert.deepEqual(
      byDefault.map((entry) => entry.name),
      (await listSpillEntries(root)).map((entry) => entry.name),
      '同样输入应给出稳定顺序',
    )
    assert.deepEqual(await listSpillEntries(join(tmpdir(), 'tmpguard-no-such-spill-root')), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('buildSpillPrompt：说明已落盘、给出条目与删除上限', () => {
  const entries = [
    { name: `${BUCKET}/dsh-site-submit-out-1`, mb: 40, ageMinutes: 120 },
    { name: `${BUCKET}/dsh-iconurl-out-1`, mb: 8, ageMinutes: 5 },
  ]
  const prompt = buildSpillPrompt({ spillRoot: '/tmp/spill', totalMb: 48, entries, maxDeletions: 7 })
  assert.equal(typeof prompt, 'string')
  assert.ok(prompt.includes('已落盘') || prompt.includes('磁盘'), '应说明这些内容已经在磁盘上')
  assert.ok(prompt.includes('/tmp/spill'), '缺溢出目录')
  assert.ok(prompt.includes('48'), '缺总体积')
  assert.ok(prompt.includes('7'), '缺删除上限')
  assert.ok(prompt.includes('deletions'), '缺 JSON 输出格式')
  for (const entry of entries) assert.ok(prompt.includes(entry.name), `缺条目 ${entry.name}`)
  assert.ok(prompt.includes('不可恢复'), '应提醒删除不可恢复')
})

test('buildSpillPrompt：空清单也说明没有可清理项', () => {
  const prompt = buildSpillPrompt({ spillRoot: '/tmp/spill', entries: [], maxDeletions: 3 })
  assert.ok(prompt.includes('没有可清理'), '空清单没说明没有可清理项')
  assert.ok(prompt.includes('deletions'))
})

test('requestCleanupPlan：显式 prompt 原样交给模型', async () => {
  const llm = fakeLlm('{"deletions": ["alpha"], "rationale": "r"}')
  const prompt = '自定义提示词：只处理已落盘条目'
  const plan = await requestCleanupPlan({
    llm,
    selection: { provider: 'fake', model: 'model-a' },
    usage: {},
    entries: [{ name: 'alpha', mb: 1, ageMinutes: 1 }],
    prompt,
  })
  assert.equal(plan.ok, true)
  assert.equal(llm.calls[0].messages[0].content[0].text, prompt)
})

test('executeSpillDeletions：只删点名条目，保留同桶其它条目', async () => {
  const root = await scratch('spill-ai-delete')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'drop-1'), { recursive: true })
    await fill(join(bucket, 'drop-1', 'a.bin'), 2)
    await mkdir(join(bucket, 'keep-1'), { recursive: true })
    await writeFile(join(bucket, 'keep-1', 'b.txt'), 'keep')

    const result = await executeSpillDeletions({
      spillRoot: root,
      names: [`${BUCKET}/drop-1`],
    })

    assert.deepEqual(result.deleted, [`${BUCKET}/drop-1`])
    assert.deepEqual(result.failed, [])
    assert.equal(result.prunedBuckets, 0, '桶里还有条目，不应剪掉')
    assert.ok(result.freedMb >= 1, `腾出空间应至少 1MB: ${result.freedMb}`)
    assert.deepEqual(await readdir(bucket), ['keep-1'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('executeSpillDeletions：删空最后一个条目后收回空桶', async () => {
  const root = await scratch('spill-ai-prune')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'only-1'), { recursive: true })
    await writeFile(join(bucket, 'only-1', 'a.txt'), 'a')

    const result = await executeSpillDeletions({ spillRoot: root, names: [`${BUCKET}/only-1`] })
    assert.equal(result.prunedBuckets, 1)
    assert.equal(await exists(bucket), false, '空桶应被收回')
    assert.deepEqual(await readdir(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('executeSpillDeletions：拒绝穿越、绝对路径、单段名、保护名与不存在的条目', async () => {
  const parent = await scratch('spill-ai-guard')
  try {
    const root = join(parent, 'spill')
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'safe-1'), { recursive: true })
    await mkdir(join(bucket, PROTECTED_NAMES[0]), { recursive: true })
    await mkdir(join(parent, 'escape'), { recursive: true })
    await writeFile(join(parent, 'escape', 'precious.txt'), 'keep me')

    const result = await executeSpillDeletions({
      spillRoot: root,
      names: [
        '../escape',
        '..',
        '.',
        '',
        '/etc/passwd',
        'single-segment',
        `${BUCKET}/../escape`,
        `${BUCKET}/a/b`,
        `${BUCKET}/a\\b`,
        `${BUCKET}/${PROTECTED_NAMES[0]}`,
        `${BUCKET}/missing`,
        `${BUCKET}/safe-1`,
      ],
    })

    assert.deepEqual(result.deleted, [`${BUCKET}/safe-1`], JSON.stringify(result.deleted))
    for (const name of ['../escape', `${BUCKET}/../escape`, `${BUCKET}/a/b`, `${BUCKET}/missing`]) {
      assert.ok(result.failed.includes(name), `应把 ${name} 记为失败`)
    }
    assert.ok(result.failed.includes(`${BUCKET}/${PROTECTED_NAMES[0]}`), '保护名应被拒绝')
    assert.ok((await stat(join(parent, 'escape', 'precious.txt'))).isFile(), '卷外文件必须原封不动')
    assert.ok(await exists(join(bucket, PROTECTED_NAMES[0])), '保护目录必须还在')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('executeSpillDeletions：空名单与缺目录都不抛', async () => {
  const root = await scratch('spill-ai-empty')
  try {
    assert.deepEqual(await executeSpillDeletions({ spillRoot: root, names: [] }), {
      deleted: [],
      freedMb: 0,
      failed: [],
      prunedBuckets: 0,
    })
    assert.deepEqual(await executeSpillDeletions({ spillRoot: root }), {
      deleted: [],
      freedMb: 0,
      failed: [],
      prunedBuckets: 0,
    })
    assert.deepEqual(
      await executeSpillDeletions({ spillRoot: join(tmpdir(), 'tmpguard-no-such-spill'), names: ['a/b'] }),
      { deleted: [], freedMb: 0, failed: ['a/b'], prunedBuckets: 0 },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanupSpilledWithAi：把清单交给模型并删除它点名的条目', async () => {
  const volume = await scratch('spill-ai-volume')
  const root = await scratch('spill-ai-engine')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'dsh-site-submit-out-1'), { recursive: true })
    await fill(join(bucket, 'dsh-site-submit-out-1', 'a.bin'), 2)
    await mkdir(join(bucket, 'dsh-site-submit-worker-1'), { recursive: true })
    await writeFile(join(bucket, 'dsh-site-submit-worker-1', 'b.txt'), 'keep')
    const reply = JSON.stringify({
      deletions: [`${BUCKET}/dsh-site-submit-out-1`],
      rationale: '久未修改的构建产物',
    })
    const llm = fakeLlm(reply)
    const { engine, events } = makeEngine({ volume, spillRoot: root, services: { llm } })

    const result = await engine.cleanupSpilledWithAi()

    assert.equal(result.action, 'spill-ai')
    assert.equal(result.deleted, 1)
    assert.equal(result.rationale, '久未修改的构建产物')
    assert.deepEqual(result.model, { provider: 'fake', model: 'model-a' })
    assert.ok(result.freedMb >= 2, `应至少腾出 2MB: ${result.freedMb}`)
    assert.ok(llm.calls.length === 1, '应只调用模型一次')
    const prompt = llm.calls[0].messages[0].content[0].text
    assert.ok(prompt.includes('dsh-site-submit-out-1'), '提示词应带条目名')
    assert.ok(prompt.includes('dsh-site-submit-worker-1'), '提示词应带同桶其它条目')
    await assert.rejects(stat(join(bucket, 'dsh-site-submit-out-1')), '点名的条目应被删掉')
    await stat(join(bucket, 'dsh-site-submit-worker-1'))
    assert.ok(events.some((event) => event.event === 'cleanup-spill-ai'), '应写清理报告')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanupSpilledWithAi：没有可用模型时返回 no-model，不删任何东西', async () => {
  const volume = await scratch('spill-ai-volume-nomodel')
  const root = await scratch('spill-ai-nomodel')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'keep-1'), { recursive: true })
    await writeFile(join(bucket, 'keep-1', 'a.txt'), 'a')
    const { engine, events } = makeEngine({
      volume,
      spillRoot: root,
      services: {},
      config: { aiCleanupModel: '' },
    })

    const result = await engine.cleanupSpilledWithAi()

    assert.equal(result.action, 'spill-ai')
    assert.equal(result.error, 'no-model')
    assert.equal(result.deleted, 0)
    assert.ok(await exists(join(bucket, 'keep-1')), '没有模型时不能删任何东西')
    assert.ok(events.some((event) => event.event === 'cleanup-spill-ai-failed'), '应写失败报告')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanupSpilledWithAi：溢出目录为空时不调用模型', async () => {
  const volume = await scratch('spill-ai-volume-empty')
  const root = await scratch('spill-ai-empty-dir')
  try {
    const llm = fakeLlm('{"deletions": [], "rationale": "unused"}')
    const { engine } = makeEngine({ volume, spillRoot: root, services: { llm } })
    const result = await engine.cleanupSpilledWithAi()
    assert.equal(result.action, 'spill-ai')
    assert.equal(result.reason, 'spill-empty')
    assert.equal(result.deleted, 0)
    assert.equal(llm.calls.length, 0, '空目录不该调用模型')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanupSpilledWithAi：模型回答空清单时视为没有可安全删除的条目', async () => {
  const volume = await scratch('spill-ai-volume-nothing')
  const root = await scratch('spill-ai-nothing')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'keep-1'), { recursive: true })
    await writeFile(join(bucket, 'keep-1', 'a.txt'), 'a')
    const llm = fakeLlm('{"deletions": [], "rationale": "都很新"}')
    const { engine, events } = makeEngine({ volume, spillRoot: root, services: { llm } })

    const result = await engine.cleanupSpilledWithAi()

    assert.equal(result.action, 'spill-ai')
    assert.equal(result.error, null, '空清单不是失败')
    assert.equal(result.deleted, 0)
    assert.equal(result.reason, 'spill-no-safe-entries')
    assert.equal(result.rationale, '模型没有点名可删的条目')
    assert.ok(await exists(join(bucket, 'keep-1')), '空清单时不能删任何东西')
    assert.ok(events.some((event) => event.event === 'cleanup-spill-ai'), '应写清理报告')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanupSpilledWithAi：模型回答坏掉时记失败，不删任何东西', async () => {
  const volume = await scratch('spill-ai-volume-bad')
  const root = await scratch('spill-ai-bad')
  try {
    const bucket = join(root, BUCKET)
    await mkdir(join(bucket, 'keep-1'), { recursive: true })
    await writeFile(join(bucket, 'keep-1', 'a.txt'), 'a')
    const llm = fakeLlm('我觉得都可以删')
    const { engine, events } = makeEngine({ volume, spillRoot: root, services: { llm } })

    const result = await engine.cleanupSpilledWithAi()

    assert.equal(result.action, 'spill-ai')
    assert.match(String(result.error), /^ai-failed:/)
    assert.equal(result.deleted, 0)
    assert.ok(await exists(join(bucket, 'keep-1')), '解析失败时不能删任何东西')
    assert.ok(events.some((event) => event.event === 'cleanup-spill-ai-failed'), '应写失败报告')
  } finally {
    await rm(volume, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})
