/**
 * 「创建内存盘」容量输入框的可输入性回归测试。
 *
 * 用户反馈：删掉默认的 2000 想输 500，刚敲下一个 `5` 就再也打不动字了。
 * 根因是输入框自己挂了 `disabled: … || !sizeValid`——中途的非法值（5 < 64）
 * 把控件连同焦点一起锁死，用户没机会把数字补完。合法与否只该约束
 * 「创建内存盘」按钮：非法时按钮不可点，并说明为什么，输入框照常可改。
 *
 * 浏览器半是被拼进同一个作用域的片段（见 scripts/build-client.mjs），这里按
 * 构建顺序求值 copy / util / styles / hooks / components，然后覆盖 copy.js 顶部
 * 声明的 `h` / `React` 两个句柄：假的 `h` 记录元素树，假的 `React` 用一份槽位
 * 数组撑住 useState，好让 onChange 之后的重渲染读到同一个草稿。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const FRAGMENTS = ['copy.js', 'util.js', 'styles.js', 'hooks.js', 'components.js']
const MIN = 64
const MAX = 16 * 1024
const DEFAULT = 2000
const INPUT_ID = 'dstg-memdisk-size'

/** 按构建顺序拼接片段，注入假句柄，返回一个可反复重渲染的挂载器。 */
function load() {
  const source = FRAGMENTS
    .map((name) => readFileSync(new URL(`../src/client/${name}`, import.meta.url), 'utf8'))
    .join('\n')
  // 一次挂载 = 一份 hook 槽位。render 只重置游标，槽位留着，
  // 否则 onChange 写进去的草稿会被下一次渲染抹掉。
  let active = null
  const React = {
    useState(initial) {
      const index = active.cursor++
      if (!(index in active.slots)) active.slots[index] = typeof initial === 'function' ? initial() : initial
      return [active.slots[index], (next) => {
        active.slots[index] = typeof next === 'function' ? next(active.slots[index]) : next
      }]
    },
    useEffect() {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useRef(initial) {
      const index = active.cursor++
      if (!(index in active.slots)) active.slots[index] = { current: initial }
      return active.slots[index]
    },
  }
  const childrenOf = (children) => (children === undefined || children === null
    ? []
    : (Array.isArray(children) ? children : [children])
      .flat(Infinity)
      .filter((child) => child !== null && child !== undefined && child !== false))
  // new Function 的函数体只看得到全局，测试里的常量得当参数递进去。
  const factory = new Function(`${source}
React = arguments[0]
h = (tag, props, children) => ({
  tag,
  props: props === undefined || props === null ? {} : props,
  children: arguments[1](children),
})
return { MemdiskSection }`)
  const { MemdiskSection } = factory(React, childrenOf)
  return {
    /** 渲染一次并返回控件；同一个返回值的 type 会接着用同一份草稿。 */
    mount(props) {
      active = { slots: [], cursor: 0 }
      let last = null
      const rerender = (next) => {
        active.cursor = 0
        last = controls(MemdiskSection(next === undefined ? props : next))
        return last
      }
      const first = rerender()
      return {
        ...first,
        /** 模拟用户改输入框，返回改完之后的控件状态。 */
        type(value) {
          last.input.props.onChange({ target: { value } })
          return rerender()
        },
      }
    },
  }
}

/** 深度遍历元素树。 */
function* walk(node) {
  if (node === null || node === undefined || typeof node !== 'object' || !node.tag) return
  yield node
  for (const child of node.children) yield* walk(child)
}

/** 取子树里的纯文本。 */
function textOf(node) {
  return node.children.map((child) => (typeof child === 'string' ? child : textOf(child))).join('')
}

/** 从一棵树里挑出输入框、创建按钮与所有 div 文本。 */
function controls(tree) {
  let input = null
  let button = null
  const texts = []
  for (const node of walk(tree)) {
    if (node.props.id === INPUT_ID) input = node
    if (node.tag === 'button' && node.props.onClick !== undefined && button === null) button = node
    if (node.tag === 'div') texts.push(textOf(node))
  }
  return { tree, input, button, texts }
}

/** 一份「平台支持、没有受管卷」的状态——只有这种状态才显示创建入口。 */
function propsOf(createState = {}, memdisks = {}) {
  return {
    t: (key) => key,
    state: {
      status: 'ready',
      data: {
        memdisks: {
          supported: true,
          namePrefix: 'DSHTmp',
          limits: { minMb: MIN, maxMb: MAX, defaultMb: DEFAULT },
          volumes: [],
          others: 0,
          ...memdisks,
        },
      },
    },
    createState: { running: false, error: '', result: null, ...createState },
    onCreate: () => {},
  }
}

test('默认值合法：输入框可编辑，按钮可点', () => {
  const { input, button } = load().mount(propsOf())
  assert.ok(input, '应渲染出容量输入框')
  assert.equal(input.props.value, String(DEFAULT))
  assert.notEqual(input.props.disabled, true, '合法值时输入框不该被禁用')
  assert.notEqual(button.props.disabled, true, '合法值时按钮不该被禁用')
  assert.equal(input.props['aria-invalid'], 'false', '合法值不该标成非法')
})

test('删空输入框：还能接着打字，只是按钮不可点', () => {
  const view = load().mount(propsOf())
  const after = view.type('')
  assert.notEqual(after.input.props.disabled, true, '空草稿也要能重新输入')
  assert.equal(after.input.props.value, '')
  assert.equal(after.button.props.disabled, true, '没有值时不该能创建')
})

test('敲下 5 这个中间态时输入框不能锁死（回归：用户想输 500）', () => {
  const view = load().mount(propsOf())
  const after = view.type('5')
  assert.notEqual(after.input.props.disabled, true, '非法中间态禁用输入框，用户就打不出后面的 00 了')
  assert.equal(after.input.props.value, '5', '草稿要原样留着，别偷偷夹成 64 或清空')
  assert.equal(after.button.props.disabled, true, '低于下限时不该建出一块 5 MB 的盘')
  assert.equal(after.input.props['aria-invalid'], 'true', '越界值要能被样式与读屏识别')
})

test('5 之后补成 500，按钮恢复可用', () => {
  const view = load().mount(propsOf())
  view.type('5')
  view.type('50')
  const after = view.type('500')
  assert.equal(after.input.props.value, '500')
  assert.notEqual(after.input.props.disabled, true)
  assert.notEqual(after.button.props.disabled, true, '500 在范围内，应该能创建')
  assert.equal(after.input.props['aria-invalid'], 'false')
})

test('超出上限：输入框照常可改，页面说明范围', () => {
  const view = load().mount(propsOf())
  const after = view.type('999999')
  assert.notEqual(after.input.props.disabled, true, '超上限同样要能改回去')
  assert.equal(after.button.props.disabled, true)
  assert.ok(after.texts.some((text) => text.includes('memdisk.sizeInvalid')),
    '按钮因为非法而灰掉时，得有一行话解释原因')
})

test('创建进行中才禁用输入框', () => {
  const { input, button } = load().mount(propsOf({ running: true }))
  assert.equal(input.props.disabled, true, '请求进行中不该再改容量')
  assert.equal(button.props.disabled, true, '请求进行中不该重复提交')
})
