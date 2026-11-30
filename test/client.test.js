/**
 * client.js 的静态断言测试。
 *
 * client.js 是浏览器产物（依赖 window.__ModuleLoader__ 和 React），不能在 Node
 * 里执行；这里只读文本做结构断言，另加一次 `node --check` 语法检查。
 *
 * client.js 由 scripts/build-client.mjs 从 src/client/*.js 拼接生成，所以：
 *   * 模块 id 走 PACKAGE_NAME 常量（拼接后仍是同一个值），断言常量与 id 两边；
 *   * 篇幅约束挪到源码片段上——产物是生成物，不该用行数卡它。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const clientPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js')
const source = readFileSync(clientPath, 'utf8')

test('模块形态：__ModuleLoader__ 的 lazy-CJS 工厂，id 等于包名', () => {
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/)
  // id 引用常量，常量本身必须是包名——两边都断言，别只认字面量或只认常量。
  assert.match(source, /id:\s*PACKAGE_NAME/)
  assert.match(source, /const PACKAGE_NAME = 'dsh-tmp-memdisk'/)
  assert.match(source, /factory\(require\)\s*\{/)
  assert.match(source, /return \{\s*inject:/)
})

test('只依赖 react，不 import 任何 Harness 内部包', () => {
  assert.ok(source.includes("require('react')"))
  assert.ok(!source.includes("require('@deepseek-ai"))
  assert.ok(!source.includes('require("@deepseek-ai'))
  assert.ok(!source.includes("from '@deepseek-ai"))
  assert.ok(!/^\s*import\s/m.test(source))
})

test('inject 声明 slots / locale / configForms', () => {
  assert.match(source, /inject:\s*\['slots',\s*'locale',\s*'configForms'\]/)
})

test('两个 slot 都注册：行配置页与插件包配置页', () => {
  assert.ok(source.includes("'plugins.row.config'"))
  assert.ok(source.includes("'plugins.bundle.config'"))
  assert.ok(source.includes("'dsh-tmp-memdisk#dsh-tmp-memdisk'"))
  assert.match(source, /register\(ROW_SLOT,\s*ROW_KEY/)
  assert.match(source, /register\(BUNDLE_SLOT,\s*PACKAGE_NAME/)
  assert.match(source, /ctx\.slots\.inject\(slot/)
})

test('四个 volatile 字段都出现在写入路径里', () => {
  for (const field of ['aiCleanup', 'aiCleanupThresholdPct', 'aiCleanupModel', 'notifyOnCleanup']) {
    assert.ok(source.includes("'" + field + "'"), 'missing field: ' + field)
  }
  assert.ok(source.includes('writeField'))
})

test('状态与手动检查走两条既有路由', () => {
  assert.ok(source.includes("'/dsh-tmp-memdisk/state'"))
  assert.ok(source.includes("'/dsh-tmp-memdisk/run'"))
  assert.match(source, /ROUTE_RUN,\s*\{ method: 'POST' \}/)
})

test('手动 AI 清理落盘文件：新路由、方法与按钮文案', () => {
  assert.ok(source.includes("'/dsh-tmp-memdisk/spill/ai-clean'"), '缺清理落盘文件的路由')
  assert.ok(source.includes('ROUTE_CLEAN_SPILL_AI'), '缺路由常量')
  assert.ok(source.includes('cleanSpillNow'), '缺手动清理回调')
  for (const key of ['spillAi.label', 'spillAi.busy', 'spillAi.done', 'spillAi.error', 'spillAi.empty', 'spillAi.hint']) {
    assert.ok(source.includes(`'${key}'`), `缺文案 ${key}`)
  }
  assert.match(source, /ROUTE_CLEAN_SPILL_AI,\s*\{ method: 'POST' \}/)
})

test('创建内存盘入口仅在没有 DSHTmp 盘时显示（用 canCreateMemdisk 守卫）', () => {
  assert.ok(source.includes('function canCreateMemdisk(info)'), '缺显示条件函数')
  assert.match(source, /const showCreate = canCreateMemdisk\(info\)/, '创建入口须由条件决定')
  assert.match(source, /showCreate\s*\n?\s*\?\s*h\('div', \{ key: 'create'/, '创建块须被条件包裹')
  // 一旦已有 DSHTmp 盘就不该再渲染创建控件（否则会建出第二块盘）
  assert.match(source, /if \(entry\.matchedByPrefix === true\) return false/)
})

test('配置页文案用「已保存到硬盘」，不再出现裸「已落盘」', () => {
  assert.ok(source.includes("'spillAi.label': '用模型清理已保存到硬盘文件'"), '按钮文案应写「已保存到硬盘」')
  assert.ok(source.includes("'spillAi.empty': '没有可清理的已保存到硬盘条目'"), '空状态文案应写「已保存到硬盘」')
  assert.ok(!source.includes('已落盘'), '配置页不应再出现让人误解的「已落盘」')
})

test('不写浏览器持久存储', () => {
  assert.ok(!source.includes('localStorage'))
  assert.ok(!source.includes('sessionStorage'))
})

test('配置一律走 ConfigPageForm：优先 set，退回 mutate', () => {
  assert.ok(source.includes("typeof form.set === 'function'"))
  assert.ok(source.includes("op: 'set'"))
  assert.ok(source.includes('form.mutate'))
})

test('可访问性与控件形态：switch / busy / progressbar / optgroup', () => {
  assert.ok(source.includes("role: 'switch'"))
  assert.ok(source.includes("'aria-checked'"))
  assert.ok(source.includes("'aria-busy'"))
  assert.ok(source.includes("'progressbar'"))
  assert.ok(source.includes("'optgroup'"))
  assert.ok(source.includes("type: 'range'"))
  assert.ok(source.includes("type: 'number'"))
})

test('阈值夹到 50–99，且关闭 AI 清理时禁用阈值控件', () => {
  assert.ok(source.includes('THRESHOLD_MIN = 50'))
  assert.ok(source.includes('THRESHOLD_MAX = 99'))
  assert.ok(source.includes('clampThreshold'))
  assert.ok(source.includes('!editable || !config.aiCleanup'))
})

test('轮询 15 秒、页面隐藏时不请求、卸载时清理', () => {
  assert.ok(source.includes('POLL_MS = 15000'), 'poll interval should be 15 seconds')
  assert.ok(source.includes('.setInterval('), 'should poll on an interval')
  assert.ok(source.includes('.clearInterval('), 'interval must be cleared on dispose')
  assert.ok(source.includes("visibilityState === 'hidden'"), 'skip polling while hidden')
  assert.ok(source.includes("visibilityState === 'visible'"), 'refresh when visible again')
  assert.ok(source.includes('removeEventListener'), 'visibility listener must be removed on dispose')
})

test('summary 视图只给一行说明', () => {
  assert.match(source, /props\.view === 'summary'/)
})

test('client.js 是生成物，每个源码片段都在 500 行以内', () => {
  assert.match(source, /^\/\/ GENERATED by scripts\/build-client\.mjs/m, 'client.js 应带生成标记')
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')
  const fragments = ['copy.js', 'util.js', 'styles.js', 'hooks.js', 'components.js', 'sidebar.js', 'main.js']
  for (const name of fragments) {
    const text = readFileSync(join(dir, name), 'utf8')
    const lines = text.split('\n').length
    assert.ok(lines <= 500, `${name} 有 ${lines} 行，超过 500 行上限，应按职责再拆`)
    assert.ok(!/^\s*(import|export)\s/m.test(text), `${name} 不能含 ESM 语法（片段是被拼接的）`)
  }
})

test('client.js 与源码片段一致（需要重新跑构建）', () => {
  const result = spawnSync(process.execPath, ['scripts/build-client.mjs', '--check'], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, String(result.stderr || result.stdout))
})

test('node --check 语法检查通过', () => {
  const result = spawnSync(process.execPath, ['--check', clientPath], { encoding: 'utf8' })
  assert.equal(result.status, 0, String(result.stderr))
})

test('侧栏那一行：注册到 sidebar.footer.action（Workspaces 下方），并带 2 秒轮询', () => {
  assert.ok(source.includes('SIDEBAR_ROW_ID'), '缺侧栏行 id 常量')
  assert.ok(source.includes("'sidebar.footer.action'"), '缺底部那一行的注册')
  // 回归：这一行在 Workspaces 区块之后、Settings 之前；不是 Workspaces 上方的面板行，
  // 也不是可点按钮（用户要的是一行纯展示信息）。
  assert.ok(source.includes("'sidebar.panellist'") === false, '不该注册面板行（那在 Workspaces 上方）')
  assert.ok(source.includes("'sidebar.panellist.trailing'") === false, '不该注册行尾内容')
  assert.match(source, /USAGE_POLL_MS\s*=\s*\d+/, '轮询间隔必须是常量，便于断言')
  assert.match(source, /createSidebarUsage\(ctx/, '侧栏行须由 ctx.effect 管装拆')
  for (const key of ['sidebar.usage.used', 'sidebar.usage.unmounted', 'sidebar.usage.unknown', 'sidebar.usage.loading', 'switch.sidebar.title']) {
    assert.ok(source.includes("'" + key + "'"), '缺文案 ' + key)
  }
})

test('client.js 含容量突增提醒开关，且中英文案齐备', () => {
  assert.match(source, /field: 'injectOnSurge'/, '配置页应渲染激增注入开关')
  assert.match(source, /switch\.surge\.title/, '开关需要标题文案 key')
  assert.match(source, /容量突增提醒/, '中文案缺失')
  assert.match(source, /Warn about sudden growth/, '英文案缺失')
})
