/**
 * 守护 conf 同步的测试：阈值（既有行为）与卷名前缀（新增约定）。
 *
 * 重点在"改写范围"：只动插件接管的几行，其余注释、自定义路径原样保留；值没变
 * 就不写盘；老卷还挂着的时候不许改名，否则守护会再建一块把内存翻倍。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  guardThresholds,
  readConfValue,
  rewriteConf,
  rewriteConfString,
  syncGuardConf,
} from '../src/host/guard-conf.js'
import { MEMDISK } from '../src/host/memdisk.js'

const BASE_CONF = `# tmpguard 配置

VOL_NAME="TmpRam"
VOL_SIZE="2GB"            # 内存占用上限
MNT="/Volumes/TmpRam"

WARN_PCT=55               # 告警水位
CRIT_PCT=80               # 强制排水
IDLE_MINS=1
`

/** 造一个带 conf 的临时目录，返回 conf 路径与读取器。 */
async function withConf(text) {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-guardconf-'))
  const conf = join(dir, 'tmpguard.conf')
  writeFileSync(conf, text, 'utf8')
  return { dir, conf, read: () => readFileSync(conf, 'utf8') }
}

// ---- 既有：阈值 ----

test('guardThresholds：AI 关闭时守护在阈值处落盘，打开时退到 +5', () => {
  assert.deepEqual(guardThresholds({ aiCleanup: false, aiCleanupThresholdPct: 90 }), { warn: 100, crit: 90 })
  assert.deepEqual(guardThresholds({ aiCleanup: true, aiCleanupThresholdPct: 90 }), { warn: 100, crit: 95 })
  assert.deepEqual(guardThresholds({ aiCleanup: true, aiCleanupThresholdPct: 97 }), { warn: 100, crit: 99 }, '封顶 99')
  assert.deepEqual(guardThresholds({}), { warn: 100, crit: 90 }, '缺配置用默认 90')
})

test('rewriteConf：只换数字，保留行尾注释与对齐', () => {
  const text = 'WARN_PCT=55               # 告警水位\n'
  const step = rewriteConf(text, 'WARN_PCT', 100)
  assert.equal(step.changed, true)
  assert.equal(step.text, 'WARN_PCT=100               # 告警水位\n')
  assert.equal(rewriteConf(text, 'WARN_PCT', 55).changed, false, '值相同时不写')
  assert.equal(rewriteConf(text, 'MISSING', 1).changed, false, '没有这一行就不动')
})

// ---- 新增：字符串值 ----

test('rewriteConfString：保留引号风格与行尾注释', () => {
  const quoted = 'VOL_NAME="TmpRam"            # 卷名\n'
  assert.equal(rewriteConfString(quoted, 'VOL_NAME', 'DSHTmp').text, 'VOL_NAME="DSHTmp"            # 卷名\n')
  const bare = 'VOL_NAME=TmpRam\n'
  assert.equal(rewriteConfString(bare, 'VOL_NAME', 'DSHTmp').text, 'VOL_NAME=DSHTmp\n')
  assert.equal(rewriteConfString(quoted, 'VOL_NAME', 'TmpRam').changed, false, '值相同时不写')
  assert.equal(rewriteConfString('OTHER=1\n', 'VOL_NAME', 'x').changed, false, '没有这一行就不动')
})

test('readConfValue：读带引号 / 不带引号 / 带注释的值', () => {
  assert.equal(readConfValue('VOL_NAME="TmpRam"\n', 'VOL_NAME'), 'TmpRam')
  assert.equal(readConfValue('VOL_NAME=TmpRam\n', 'VOL_NAME'), 'TmpRam')
  assert.equal(readConfValue('VOL_NAME="TmpRam"   # 注释\n', 'VOL_NAME'), 'TmpRam')
  assert.equal(readConfValue('OTHER=1\n', 'VOL_NAME'), '')
})

// ---- 新增：卷名前缀 ----

test('syncGuardConf：VOL_NAME 不合前缀时改成 DSHTmp，并把 MNT 一起改到一致', async () => {
  const { dir, conf, read } = await withConf(BASE_CONF)
  try {
    const result = syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      isMounted: () => false,
    })
    assert.equal(result.synced, true)
    const text = read()
    assert.match(text, /VOL_NAME="DSHTmp"/)
    assert.match(text, /MNT="\/Volumes\/DSHTmp"/)
    assert.match(text, /# tmpguard 配置/, '注释要保留')
    assert.match(text, /VOL_SIZE="2GB"/, '别的行不动')
    assert.ok(result.changed.some((entry) => entry.includes('VOL_NAME=DSHTmp')), `changed: ${result.changed}`)
    assert.ok(result.changed.some((entry) => entry.startsWith('MNT=')), `changed: ${result.changed}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardConf：老卷还挂着时拒绝改名，只报告原因', async () => {
  const { dir, conf, read } = await withConf(BASE_CONF)
  try {
    const before = read()
    const result = syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      // 旧的 TmpRam 还挂着：此时改名会让守护另建一块 DSHTmp，内存翻倍
      isMounted: (mount) => mount === '/Volumes/TmpRam',
    })
    const text = read()
    assert.match(text, /VOL_NAME="TmpRam"/, '不该改名')
    assert.ok(result.warnings.some((warning) => warning.includes('/Volumes/TmpRam')), `warnings: ${result.warnings}`)
    assert.ok(conf !== '', 'conf 路径要回传')
    assert.notEqual(text, '', before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 阈值已经是目标值的 conf：这样"没东西可改 → 不写盘"才成立。 */
const SYNCED_CONF = BASE_CONF.replace('WARN_PCT=55', 'WARN_PCT=100').replace('CRIT_PCT=80', 'CRIT_PCT=90')

test('syncGuardConf：已经符合前缀时不动 conf', async () => {
  const { dir, conf, read } = await withConf(SYNCED_CONF.replace('TmpRam', 'DSHTmp'))
  try {
    const before = read()
    const result = syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      isMounted: () => false,
    })
    assert.equal(result.synced, true)
    assert.equal(read(), before, '没有要改的东西就不写盘')
    assert.deepEqual(result.changed, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardConf：已带前缀的自定义名（如 DSHTmpBig）保留', async () => {
  const { dir, conf, read } = await withConf(SYNCED_CONF.replace('TmpRam', 'DSHTmpBig'))
  try {
    const before = read()
    syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      isMounted: () => false,
    })
    assert.equal(read(), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardConf：MNT 是自定义路径时只改 VOL_NAME，不擅自搬挂载点', async () => {
  const text = BASE_CONF.replace('MNT="/Volumes/TmpRam"', 'MNT="/Users/someone/ram"')
  const { dir, conf, read } = await withConf(text)
  try {
    const result = syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      isMounted: () => false,
    })
    const after = read()
    assert.match(after, /VOL_NAME="DSHTmp"/, '卷名要合规')
    assert.match(after, /MNT="\/Users\/someone\/ram"/, '自定义挂载点不动')
    assert.ok(result.changed.some((entry) => entry.includes('VOL_NAME')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardConf：没有 VOL_NAME 行时按守护默认（DSHTmp）处理，不必补写', async () => {
  const text = BASE_CONF.replace('VOL_NAME="TmpRam"\n', '')
  const { dir, conf, read } = await withConf(text)
  try {
    const before = read()
    syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      isMounted: () => false,
    })
    // 阈值仍会被同步，但不会凭空插入 VOL_NAME
    assert.ok(!read().includes('VOL_NAME'))
    assert.notEqual(read(), before, '阈值应当被写入')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGuardConf：conf 不存在时安静跳过', () => {
  const result = syncGuardConf({ guardScript: '/nonexistent/tmpguard.sh' }, { aiCleanup: false, aiCleanupThresholdPct: 90 })
  assert.equal(result.synced, false)
  assert.deepEqual(result.changed, [])
  assert.deepEqual(result.warnings, [])
})

test('syncGuardConf：第一次改写前留一份 .bak-first-sync', async () => {
  const { dir, conf, read } = await withConf(BASE_CONF)
  try {
    const original = read()
    syncGuardConf({ guardScript: join(dir, 'tmpguard.sh') }, { aiCleanup: false, aiCleanupThresholdPct: 90 }, {
      isMounted: () => false,
    })
    const backup = `${conf}.bak-first-sync`
    assert.equal(existsSync(backup), true)
    assert.equal(readFileSync(backup, 'utf8'), original, '备份应是改写前的内容')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MEMDISK.namePrefix 与 conf 默认卷名一致', () => {
  assert.equal(MEMDISK.namePrefix, 'DSHTmp')
})
