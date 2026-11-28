/**
 * ai.js 的测试：模型调用与删除执行。
 *
 * 不真的调模型：llm 用手写的 async generator 扮演，chunk 形状照契约
 * （`text-delta` / `finish` / `usage`）。也不真的删用户文件：删除只在
 * mkdtemp 造出来的临时目录里做，测完删掉。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PROTECTED_NAMES } from '../src/host/contract.js'
import { executeDeletions, requestCleanupPlan } from '../src/host/ai.js'

const USAGE = {
  mounted: true,
  mount: '/Volumes/DSHTmp',
  totalMb: 2048,
  usedMb: 1900,
  freeMb: 148,
  pct: 93,
}

const ENTRIES = [
  { name: 'alpha', path: '/Volumes/DSHTmp/alpha', mb: 120, ageMinutes: 5 },
  { name: 'beta', path: '/Volumes/DSHTmp/beta', mb: 60, ageMinutes: 30 },
]

const SELECTION = { provider: 'deepseek', model: 'deepseek-chat' }

/** 模型回答的正文：契约要求的 JSON 形状。 */
function reply(deletions = ['alpha'], rationale = 'alpha 最大且最旧') {
  return JSON.stringify({ deletions, rationale })
}

const delta = (text) => ({ type: 'text-delta', text })
const finish = (kind = 'stop') => ({ type: 'finish', reason: { kind } })

/** 假 llm：按脚本吐 chunk，并记下被调用时的参数。 */
function fakeLlm(chunks) {
  const seen = []
  return {
    seen,
    stream(options) {
      seen.push(options)
      return (async function* generate() {
        for (const chunk of chunks) yield chunk
      })()
    },
  }
}

/** 假 llm：一直等到被 abort 才抛 AbortError（用来测超时）。 */
function stuckLlm() {
  return {
    stream({ signal }) {
      return (async function* generate() {
        await new Promise((resolve) => {
          if (!signal || signal.aborted) return resolve()
          signal.addEventListener('abort', resolve, { once: true })
        })
        const error = new Error('aborted by tmpguard')
        error.name = 'AbortError'
        throw error
      })()
    },
  }
}

/** 假 llm：吐一段正文后直接抛错（用来测传输失败）。 */
function brokenLlm(message = 'connection reset') {
  return {
    stream() {
      return (async function* generate() {
        yield delta('半截')
        throw new Error(message)
      })()
    },
  }
}

/** 建一个临时目录当假内存盘。 */
async function scratch(label) {
  return mkdtemp(join(tmpdir(), `tmpguard-${label}-`))
}

test('requestCleanupPlan：正常回答解析成删除名单', async () => {
  const llm = fakeLlm([delta(reply()), finish('stop')])
  const plan = await requestCleanupPlan({ llm, selection: SELECTION, usage: USAGE, entries: ENTRIES })

  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.deepEqual(plan.deletions, ['alpha'])
  assert.equal(plan.rationale, 'alpha 最大且最旧')

  // 契约要求的调用形状：provider/model/messages/signal 都传到位
  assert.equal(llm.seen.length, 1)
  const options = llm.seen[0]
  assert.equal(options.provider, 'deepseek')
  assert.equal(options.model, 'deepseek-chat')
  assert.equal(options.messages[0].role, 'user')
  assert.equal(options.messages[0].content[0].type, 'text')
  assert.ok(options.messages[0].content[0].text.includes('alpha'), '提示词里应带条目名')
  assert.ok(options.signal instanceof AbortSignal, '应传 AbortSignal 以便超时中断')
})

test('requestCleanupPlan：不在白名单里的名字被丢掉（由 policy 过滤）', async () => {
  const llm = fakeLlm([
    delta(reply(['alpha', 'not-in-list', PROTECTED_NAMES[0]])),
    finish('stop'),
  ])
  const plan = await requestCleanupPlan({ llm, selection: SELECTION, usage: USAGE, entries: ENTRIES })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.deletions, ['alpha'])
})

test('requestCleanupPlan：模型回答不是 JSON 时返回 parse 错误', async () => {
  const llm = fakeLlm([delta('抱歉，我不能这么做。'), finish('stop')])
  const plan = await requestCleanupPlan({ llm, selection: SELECTION, usage: USAGE, entries: ENTRIES })
  assert.equal(plan.ok, false)
  assert.ok(plan.error.startsWith('parse:'), `error 应带 parse 前缀: ${plan.error}`)
})

test('requestCleanupPlan：finish 不是 stop 时算失败', async () => {
  const llm = fakeLlm([delta('{'), finish('error')])
  const plan = await requestCleanupPlan({ llm, selection: SELECTION, usage: USAGE, entries: ENTRIES })
  assert.deepEqual(plan, { ok: false, error: 'finish:error' })
})

test('requestCleanupPlan：流结束但没给 finish 也算失败', async () => {
  const llm = fakeLlm([delta(reply())])
  const plan = await requestCleanupPlan({ llm, selection: SELECTION, usage: USAGE, entries: ENTRIES })
  assert.deepEqual(plan, { ok: false, error: 'finish:none' })
})

test('requestCleanupPlan：缺 llm 或模型时明确说缺什么', async () => {
  const noLlm = await requestCleanupPlan({ llm: null, selection: SELECTION, usage: USAGE, entries: ENTRIES })
  assert.deepEqual(noLlm, { ok: false, error: 'no-llm' })

  const llm = fakeLlm([delta(reply()), finish('stop')])
  for (const selection of [{ provider: '', model: 'm' }, { provider: 'p', model: '' }, null, {}]) {
    const plan = await requestCleanupPlan({ llm, selection, usage: USAGE, entries: ENTRIES })
    assert.deepEqual(plan, { ok: false, error: 'no-model' }, `selection=${JSON.stringify(selection)}`)
  }
  assert.equal(llm.seen.length, 0, '缺模型时不该真的发起调用')
})

test('requestCleanupPlan：超时后中断并返回 timeout', { timeout: 10_000 }, async () => {
  const plan = await requestCleanupPlan({
    llm: stuckLlm(),
    selection: SELECTION,
    usage: USAGE,
    entries: ENTRIES,
    timeoutMs: 40,
  })
  assert.deepEqual(plan, { ok: false, error: 'timeout' })
})

test('requestCleanupPlan：传输中途抛错转成 stream 错误，不往上抛', async () => {
  const plan = await requestCleanupPlan({
    llm: brokenLlm('connection reset'),
    selection: SELECTION,
    usage: USAGE,
    entries: ENTRIES,
  })
  assert.equal(plan.ok, false)
  assert.ok(plan.error.startsWith('stream:'), `error 应带 stream 前缀: ${plan.error}`)
})

test('executeDeletions：只删点名的一级条目，保护名与不存在的不动', async () => {
  const mount = await scratch('ai-delete')
  try {
    for (const name of ['alpha', 'beta']) {
      await mkdir(join(mount, name))
      await writeFile(join(mount, name, 'blob.bin'), Buffer.alloc(2 * 1024 * 1024, 0x63))
    }
    await mkdir(join(mount, PROTECTED_NAMES[0]))
    await writeFile(join(mount, 'keep.txt'), 'keep')

    const result = await executeDeletions({ mount, names: ['alpha', 'beta'] })

    assert.deepEqual(result.deleted, ['alpha', 'beta'])
    assert.deepEqual(result.failed, [])
    assert.ok(Number.isFinite(result.freedMb) && result.freedMb >= 0, `freedMb 应是非负数: ${result.freedMb}`)

    const left = (await readdir(mount)).sort()
    assert.deepEqual(left, [PROTECTED_NAMES[0], 'keep.txt'].sort(), `只剩保护名与无关文件: ${left.join(',')}`)
  } finally {
    await rm(mount, { recursive: true, force: true })
  }
})

test('executeDeletions：拒绝穿越、保护名与不存在的条目', async () => {
  const parent = await scratch('ai-guard')
  const mount = join(parent, 'mount')
  try {
    await mkdir(mount)
    await mkdir(join(mount, 'alpha'))
    await mkdir(join(mount, PROTECTED_NAMES[0]))
    // 卷外的诱饵：任何 `../` 之类的尝试都不该碰到它
    await mkdir(join(parent, 'escape'))
    await writeFile(join(parent, 'escape', 'precious.txt'), 'keep me')

    const result = await executeDeletions({
      mount,
      names: ['../escape', '..', '.', '', 'a/b', 'a\\b', PROTECTED_NAMES[0], 'missing', 'alpha'],
    })

    assert.deepEqual(result.deleted, ['alpha'], `只该删 alpha: ${JSON.stringify(result.deleted)}`)
    assert.ok(result.failed.includes(PROTECTED_NAMES[0]), '保护名应被拒绝')
    assert.ok(result.failed.includes('../escape'), '穿越名应被拒绝')
    assert.ok(result.failed.includes('a/b') && result.failed.includes('a\\b'), '带分隔符的名字应被拒绝')
    assert.ok(result.failed.includes('missing'), '不存在的条目应记为失败')

    assert.ok((await stat(join(parent, 'escape', 'precious.txt'))).isFile(), '卷外文件必须原封不动')
    assert.ok((await stat(join(mount, PROTECTED_NAMES[0]))).isDirectory(), '保护目录必须还在')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('executeDeletions：空名单与缺卷都不抛', async () => {
  const mount = await scratch('ai-empty')
  try {
    assert.deepEqual(await executeDeletions({ mount, names: [] }), {
      deleted: [],
      freedMb: 0,
      failed: [],
    })
    assert.deepEqual(await executeDeletions({ mount }), { deleted: [], freedMb: 0, failed: [] })

    const missing = await executeDeletions({
      mount: join(tmpdir(), 'tmpguard-no-such-mount'),
      names: ['alpha'],
    })
    assert.deepEqual(missing.deleted, [])
    assert.deepEqual(missing.failed, ['alpha'])
    assert.equal(missing.freedMb, 0)
  } finally {
    await rm(mount, { recursive: true, force: true })
  }
})
