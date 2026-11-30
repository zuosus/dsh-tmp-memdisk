/**
 * 配置页表单的本地回显（乐观更新）测试。
 *
 * 浏览器半的片段是被拼接进同一个作用域的（见 scripts/build-client.mjs），所以这里
 * 按构建顺序把 copy.js 与 util.js 拼起来、用假模块工厂求值，直接测 readSnapshot /
 * writeField 与覆盖层纯函数。util 不依赖 React，两个句柄留空即可。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const FRAGMENTS = ['copy.js', 'util.js']
const source = FRAGMENTS
  .map((name) => readFileSync(new URL(`../src/client/${name}`, import.meta.url), 'utf8'))
  .join('\n')

/** 按构建脚本的方式求值片段，并导出要测的函数。 */
function loadUtil() {
  const factory = new Function(`${source}
return {
  readSnapshot, writeField, needsLocalEcho,
  emptyLocal, snapshotRevision, applyLocalWrite, dropLocalField, pruneLocal, mergeLocal,
  describeSpillClean, describeSpillError, truncateText, readConfigValue,
}`)
  return factory()
}

const {
  readSnapshot, writeField, needsLocalEcho,
  emptyLocal, snapshotRevision, applyLocalWrite, dropLocalField, pruneLocal, mergeLocal,
  describeSpillClean, describeSpillError, truncateText, readConfigValue,
} = loadUtil()

/** 一份 ready 快照，字段与 ConfigFormSnapshot 一致。 */
function snapshotOf(value, revision, extra) {
  return { status: 'ready', value, base: {}, user: {}, revision, writable: true, ...extra }
}

const HOST_VALUE = {
  aiCleanup: false,
  aiCleanupThresholdPct: 90,
  aiCleanupModel: '',
  notifyOnCleanup: true,
}

test('readSnapshot：控制器形状与 { state, mutate } 形状都能读', () => {
  const state = snapshotOf(HOST_VALUE, 7)
  assert.equal(readSnapshot({ getSnapshot: () => state }), state)
  assert.equal(readSnapshot({ state, mutate: () => Promise.resolve(true) }), state)
  assert.equal(readSnapshot(undefined).status, 'unavailable')
  assert.equal(readSnapshot({}).status, 'unavailable')
})

test('needsLocalEcho：只有没有推送通道的形状才叠覆盖', () => {
  assert.equal(needsLocalEcho({ state: snapshotOf(HOST_VALUE, 7), mutate: () => {} }), true)
  assert.equal(needsLocalEcho({
    getSnapshot: () => snapshotOf(HOST_VALUE, 7),
    subscribe: () => () => {},
    set: () => Promise.resolve(true),
    mutate: () => Promise.resolve(true),
  }), false)
  assert.equal(needsLocalEcho(undefined), false)
  assert.equal(needsLocalEcho({}), false)
})

test('writeField：{ state, mutate } 形状发一条 set 操作并返回受理结果', async () => {
  const calls = []
  const form = {
    state: snapshotOf(HOST_VALUE, 7),
    mutate: ((ops) => {
      calls.push(ops)
      return Promise.resolve(true)
    }),
  }
  assert.equal(await writeField(form, 'aiCleanup', true), true)
  assert.deepEqual(calls, [[{ op: 'set', path: ['aiCleanup'], value: true }]])
})

test('writeField：返回 false / reject / 抛异常都归一成失败，不抛给调用方', async () => {
  assert.equal(await writeField({ mutate: () => Promise.resolve(false) }, 'aiCleanup', true), false)
  assert.equal(await writeField({ mutate: () => Promise.reject(new Error('boom')) }, 'aiCleanup', true), false)
  assert.equal(await writeField({ mutate: () => { throw new Error('boom') } }, 'aiCleanup', true), false)
  assert.equal(await writeField(undefined, 'aiCleanup', true), false)
})

test('writeField：控制器形状优先 set', async () => {
  const seen = []
  const form = {
    set: (field, value) => {
      seen.push([field, value])
      return Promise.resolve(true)
    },
    mutate: () => {
      throw new Error('不该走到 mutate')
    },
  }
  assert.equal(await writeField(form, 'aiCleanupModel', 'qwenwork/x'), true)
  assert.deepEqual(seen, [['aiCleanupModel', 'qwenwork/x']])
})

test('叠加生效：覆盖层的值盖在 Host 的 value 上，快照本身不变', () => {
  const host = snapshotOf(HOST_VALUE, 7)
  const local = applyLocalWrite(emptyLocal(), 'aiCleanup', true, 7)
  const merged = mergeLocal(host, local)
  assert.equal(merged.value.aiCleanup, true)
  // Host 的其余字段与版本、状态原样保留
  assert.equal(merged.value.aiCleanupThresholdPct, 90)
  assert.equal(merged.value.notifyOnCleanup, true)
  assert.equal(merged.revision, 7)
  assert.equal(merged.status, 'ready')
  // 不就地改快照
  assert.equal(host.value.aiCleanup, false)
  assert.equal(snapshotRevision(host), 7)
})

test('revision 变化后覆盖失效：以 Host 的值为准', () => {
  const local = applyLocalWrite(emptyLocal(), 'aiCleanup', true, 7)
  const next = snapshotOf({ ...HOST_VALUE, aiCleanup: false }, 8)
  const merged = mergeLocal(next, local)
  assert.equal(merged.value.aiCleanup, false)
  // 同一份快照引用返回，避免多余渲染
  assert.equal(merged, next)
  // 清理后覆盖表里也不再有旧版本
  assert.deepEqual(pruneLocal(local, 8), {})
  // 同一版本时保留
  assert.equal(pruneLocal(local, 7), local)
})

test('unavailable / 只读时不叠加：不许假装写成功', () => {
  const local = applyLocalWrite(emptyLocal(), 'aiCleanup', true, 7)
  const unavailable = snapshotOf(HOST_VALUE, 7, { status: 'unavailable' })
  assert.equal(mergeLocal(unavailable, local), unavailable)
  const readonly = snapshotOf(HOST_VALUE, 7, { writable: false })
  assert.equal(mergeLocal(readonly, local), readonly)
})

test('写入失败撤销：撤掉覆盖后回到 Host 的值', async () => {
  const host = snapshotOf(HOST_VALUE, 7)
  let local = applyLocalWrite(emptyLocal(), 'aiCleanup', true, 7)
  assert.equal(mergeLocal(host, local).value.aiCleanup, true)
  const accepted = await writeField({ mutate: () => Promise.resolve(false) }, 'aiCleanup', true)
  assert.equal(accepted, false)
  if (!accepted) local = dropLocalField(local, 'aiCleanup')
  assert.equal(mergeLocal(host, local).value.aiCleanup, false)
  assert.equal(mergeLocal(host, local), host)
})

test('多字段各自独立：撤一个不影响另一个，换版本时一起失效', () => {
  let local = emptyLocal()
  local = applyLocalWrite(local, 'aiCleanup', true, 7)
  local = applyLocalWrite(local, 'notifyOnCleanup', false, 7)
  const host = snapshotOf(HOST_VALUE, 7)
  const merged = mergeLocal(host, local)
  assert.equal(merged.value.aiCleanup, true)
  assert.equal(merged.value.notifyOnCleanup, false)
  // 撤掉通知的覆盖，AI 清理的覆盖还在
  const onlyAi = dropLocalField(local, 'notifyOnCleanup')
  assert.deepEqual(Object.keys(onlyAi), ['aiCleanup'])
  const afterDrop = mergeLocal(snapshotOf(HOST_VALUE, 7), onlyAi)
  assert.equal(afterDrop.value.aiCleanup, true)
  assert.equal(afterDrop.value.notifyOnCleanup, true)
  // revision 变了，两份覆盖都失效
  const later = snapshotOf(HOST_VALUE, 9)
  assert.equal(mergeLocal(later, local), later)
})

test('纯函数不改传入对象；无覆盖时原样返回快照', () => {
  const local = emptyLocal()
  const next = applyLocalWrite(local, 'aiCleanup', true, undefined)
  assert.deepEqual(local, {})
  assert.equal(next.aiCleanup.revision, undefined)
  const host = snapshotOf(HOST_VALUE, 7)
  assert.equal(mergeLocal(host, emptyLocal()), host)
  const nothing = emptyLocal()
  assert.equal(dropLocalField(nothing, 'aiCleanup'), nothing)
})

test('readConfigValue：激增开关必须随行读出，否则页面永远显示关', () => {
  const off = readConfigValue(snapshotOf({ ...HOST_VALUE, injectOnSurge: false }, 7))
  assert.equal(off.injectOnSurge, false, 'false 要读出 false，让控件成为受控的')
  const on = readConfigValue(snapshotOf({ ...HOST_VALUE, injectOnSurge: true }, 7))
  assert.equal(on.injectOnSurge, true, 'Host 已存 true，重开页面就必须显示开')
  const wrapped = readConfigValue(snapshotOf({ ...HOST_VALUE, injectOnSurge: { get: () => true } }, 7))
  assert.equal(wrapped.injectOnSurge, true, 'volatile 字段在快照里是 { get() } 引用')
  const missing = readConfigValue(snapshotOf(HOST_VALUE, 7))
  assert.equal(missing.injectOnSurge, false, '快照缺失该字段时按默认关闭')
})

test('readConfigValue：本地回显叠上去后，激增开关立刻显示为开', () => {
  const host = snapshotOf({ ...HOST_VALUE, injectOnSurge: false }, 7)
  const local = applyLocalWrite(emptyLocal(), 'injectOnSurge', true, 7)
  assert.equal(readConfigValue(mergeLocal(host, local)).injectOnSurge, true)
})

test('readConfigValue：侧栏用量开关同样必须随行读出（默认打开）', () => {
  const on = readConfigValue(snapshotOf({ ...HOST_VALUE, sidebarUsage: true }, 7))
  assert.equal(on.sidebarUsage, true)
  const off = readConfigValue(snapshotOf({ ...HOST_VALUE, sidebarUsage: false }, 7))
  assert.equal(off.sidebarUsage, false, 'false 要读出 false，否则关不掉侧栏那一行')
  const wrapped = readConfigValue(snapshotOf({ ...HOST_VALUE, sidebarUsage: { get: () => false } }, 7))
  assert.equal(wrapped.sidebarUsage, false, 'volatile 字段在快照里是 { get() } 引用')
  const missing = readConfigValue(snapshotOf(HOST_VALUE, 7))
  assert.equal(missing.sidebarUsage, true, '快照缺失该字段时按默认打开')
})

test('describeSpillClean：删除数与腾出空间，附加模型理由', () => {
  const t = (key, params) => {
    if (key === 'spillAi.done') return `done ${params.count} ${params.mb}`
    if (key === 'spillAi.rationale') return `why ${params.text}`
    if (key === 'spillAi.empty') return 'empty'
    return key
  }
  assert.equal(
    describeSpillClean(t, { deleted: 2, freedMb: 1536, rationale: '旧构建' }),
    'done 2 1.5 GB · why 旧构建',
  )
  assert.equal(describeSpillClean(t, { reason: 'spill-empty' }), 'empty')
  assert.equal(describeSpillClean(t, null), '')
})

test('describeSpillClean：理由过长时截断', () => {
  const t = (key, params) => (key === 'spillAi.rationale' ? params.text : '')
  const text = describeSpillClean(t, { deleted: 0, freedMb: 0, rationale: 'x'.repeat(200) })
  assert.ok(text.length <= 143, `理由应截断: ${text.length}`)
  assert.ok(text.endsWith('…'), '截断后应有省略号')
})

test('describeSpillError：no-model 翻成可读提示，其它原样', () => {
  const t = (key) => (key === 'spillAi.noModel' ? '没有可用模型' : key)
  assert.equal(describeSpillError(t, 'no-model'), '没有可用模型')
  assert.equal(describeSpillError(t, 'ai-failed:no-model'), '没有可用模型')
  assert.equal(describeSpillError(t, 'boom'), 'boom')
})

test('truncateText：不超长时原样返回', () => {
  assert.equal(truncateText('abc', 5), 'abc')
  assert.equal(truncateText('abcdef', 4), 'abc…')
})
