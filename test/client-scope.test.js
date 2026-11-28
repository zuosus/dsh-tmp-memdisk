/**
 * 浏览器半的作用域隔离测试。
 *
 * client.js 由 Host 以 classic `<script>` 注入同一个页面：页面上所有插件的顶层
 * `const` / `let` 共享同一个全局词法环境。重名时，后加载的那份脚本会在编译期抛
 * `SyntaxError: Identifier '…' has already been declared`，整份脚本被丢弃，
 * `window.__ModuleLoader__.load` 根本不会执行——Host 只会看到
 * “loaded without registering”，与模块 id 无关。
 *
 * 这里用 dsh-yazi 与本产物真实撞过的名字做前置声明，复现那次失败；同时确认
 * 产物不再向全局词法作用域留下任何自己的名字。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

const clientPath = new URL('../client.js', import.meta.url)
const source = readFileSync(clientPath, 'utf8')
const PACKAGE_ID = '@local/dsh-tmpguard'

/** dsh-yazi 与本产物重叠的顶层名字（2026-11-29 实测撞上 PACKAGE_NAME 等 9 个）。 */
const FOREIGN_NAMES = [
  ['CSS', "''"],
  ['DICT', '{}'],
  ['EN', '{}'],
  ['NS', "'yazi'"],
  ['PACKAGE_NAME', "'dsh-yazi'"],
  ['STYLE_ID', "'yazi-styles'"],
  ['ZH', '{}'],
  ['ensureStyles', '() => {}'],
  ['makeT', '() => () => ""'],
]

const prelude = FOREIGN_NAMES.map(([name, value]) => `const ${name} = ${value};`).join('\n')

/** 在独立 vm 上下文里加载产物，返回注册到的模块 id 列表。 */
function load(foreign) {
  const registered = []
  const window = {
    __ModuleLoader__: {
      load(spec) {
        registered.push(spec && spec.id)
      },
    },
  }
  const context = createContext({ window, document: {} })
  if (foreign) runInContext(prelude, context)
  runInContext(source, context)
  return registered
}

test('与已加载插件顶层常量重名时仍然完成注册', () => {
  assert.deepEqual(load(true), [PACKAGE_ID])
})

test('产物不占用全局词法名字：先加载产物，别的插件仍能声明同名常量', () => {
  const context = createContext({ window: { __ModuleLoader__: { load() {} } }, document: {} })
  runInContext(source, context)
  assert.doesNotThrow(() => runInContext(prelude, context))
})
