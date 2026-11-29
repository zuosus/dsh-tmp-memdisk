/**
 * "创建内存盘"入口的显示条件：只有找不到 DSHTmp 前缀的 memdisk 时才出现。
 *
 * 浏览器半的片段是被拼接进同一个作用域的（见 scripts/build-client.mjs），所以这里
 * 按构建顺序把 copy.js 与 util.js 拼起来、用 new Function 求值，直接测纯函数
 * canCreateMemdisk。React 句柄留空即可——它不依赖 React。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = ['copy.js', 'util.js']
  .map((name) => readFileSync(new URL(`../src/client/${name}`, import.meta.url), 'utf8'))
  .join('\n')

const factory = new Function(`${source}\nreturn { canCreateMemdisk, NAME_PREFIX }`)
const { canCreateMemdisk, NAME_PREFIX } = factory()

test('前缀常量与插件约定一致', () => {
  assert.equal(NAME_PREFIX, 'DSHTmp')
})

test('状态未知时不显示创建，避免误建第二块盘', () => {
  assert.equal(canCreateMemdisk(null), false)
  assert.equal(canCreateMemdisk(undefined), false)
  assert.equal(canCreateMemdisk({}), false)
})

test('找到 DSHTmp 前缀的卷时不显示创建', () => {
  const info = {
    namePrefix: 'DSHTmp',
    volumes: [
      { name: 'DSHTmp', mounted: true, matchedByPrefix: true },
      { name: 'SomeoneElse', mounted: true },
    ],
  }
  assert.equal(canCreateMemdisk(info), false)
})

test('前缀匹配大小写不敏感', () => {
  assert.equal(canCreateMemdisk({ namePrefix: 'DSHTmp', volumes: [{ name: 'dshtmp-2' }] }), false)
})

test('matchedByPrefix 标记也能挡住创建（名字缺失时）', () => {
  assert.equal(canCreateMemdisk({ namePrefix: 'DSHTmp', volumes: [{ name: '', matchedByPrefix: true }] }), false)
})

test('只有非前缀卷时才显示创建', () => {
  assert.equal(canCreateMemdisk({ namePrefix: 'DSHTmp', volumes: [{ name: 'Other' }] }), true)
})

test('没有卷时显示创建', () => {
  assert.equal(canCreateMemdisk({ namePrefix: 'DSHTmp', volumes: [] }), true)
})

test('没有 namePrefix 字段时回落到默认前缀', () => {
  assert.equal(canCreateMemdisk({ volumes: [{ name: 'DSHTmp' }] }), false)
  assert.equal(canCreateMemdisk({ volumes: [{ name: 'Other' }] }), true)
})
