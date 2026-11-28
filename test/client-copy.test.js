/**
 * 客户端文案与 Host 默认值的一致性检查。
 *
 * client.js 是中英双语的单文件产物，字典写错一个键就会在界面上直接露出
 * `switch.aiCleanup.title` 这种原始键。这里把源码里所有 `t('…')` 用到的键
 * 抽出来，逐个核对 zh / en 两份字典都定义过；同时核对 UI 里的默认值与
 * src/host/contract.js 保持一致。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DEFAULTS, THRESHOLD } from '../src/host/contract.js'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 把 client.js 顶部两份字典求值出来：截取 EN / ZH / DICT 定义并执行。 */
function extractDicts() {
  const start = source.indexOf('const EN = {')
  const dictLine = 'const DICT = { en: EN, zh: ZH }'
  const end = source.indexOf(dictLine)
  assert.ok(start > 0 && end > start, '应能找到 EN/ZH/DICT 定义')
  const slice = source.slice(start, end + dictLine.length)
  const factory = new Function(`${slice}\nreturn DICT`)
  return factory()
}

test('每个 t() 用到的键都在 zh 与 en 字典里', () => {
  const dicts = extractDicts()
  assert.ok(dicts.zh && dicts.en, '应有 zh 与 en 两份字典')
  const used = new Set()
  const pattern = /\bt\(\s*'([a-zA-Z][\w.]*)'/g
  let match
  while ((match = pattern.exec(source)) !== null) used.add(match[1])
  assert.ok(used.size > 20, `应抽出足够多的键，实际 ${used.size}`)
  const missingZh = [...used].filter((key) => dicts.zh[key] === undefined)
  const missingEn = [...used].filter((key) => dicts.en[key] === undefined)
  assert.deepEqual(missingZh, [], 'zh 字典缺这些键')
  assert.deepEqual(missingEn, [], 'en 字典缺这些键')
})

test('zh 与 en 的键集合一致，没有单边定义的键', () => {
  const dicts = extractDicts()
  const zh = Object.keys(dicts.zh).sort()
  const en = Object.keys(dicts.en).sort()
  assert.deepEqual(zh, en, '两边键集合应一致')
})

test('文案里没有残留的占位符不匹配（{x} 在两份字典里成对出现）', () => {
  const dicts = extractDicts()
  for (const key of Object.keys(dicts.zh)) {
    const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    assert.deepEqual(
      placeholders(dicts.zh[key]),
      placeholders(dicts.en[key]),
      `${key} 的中英占位符应一致`,
    )
  }
})

test('UI 里的阈值范围与 Host 的 THRESHOLD 一致', () => {
  const dicts = extractDicts()
  void dicts
  assert.equal(THRESHOLD.min, 50)
  assert.equal(THRESHOLD.max, 99)
  assert.equal(THRESHOLD.default, 90)
  // client.js 自己复制了一份常量（它是单文件产物）
  assert.match(source, new RegExp(`THRESHOLD_MIN\\s*=\\s*${THRESHOLD.min}\\b`))
  assert.match(source, new RegExp(`THRESHOLD_MAX\\s*=\\s*${THRESHOLD.max}\\b`))
})

test('UI 的默认值与 Host DEFAULTS 一致：AI 关闭、通知打开', () => {
  assert.equal(DEFAULTS.aiCleanup, false)
  assert.equal(DEFAULTS.notifyOnCleanup, true)
  assert.equal(DEFAULTS.aiCleanupThresholdPct, 90)
  // 关闭 AI 清理时阈值控件必须显示为不可用（文案里有对应提示）
  assert.match(source, /disabled:\s*props\.disabled/)
})

test('summary 视图只返回一行说明，不渲染整张卡片', () => {
  assert.match(source, /props\.view === 'summary'/)
  assert.match(source, /dstg-summary/)
})
