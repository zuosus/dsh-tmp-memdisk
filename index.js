import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_DIR_NAME } from './src/host/contract.js'
import { Config, resolveConfig } from './src/host/config.js'
import { createEngine } from './src/host/engine.js'
import { resolveStartupMount, collectMemdisks, createMemdisk, memdiskLimits } from './src/host/memdisk.js'
import { createDispatcher } from './src/host/dispatcher.js'
import { registerRoutes } from './src/host/routes.js'
import { syncGuardConf } from './src/host/guard-conf.js'
import { createSurgeDetector } from './src/host/surge.js'
import { createAgentNotifier } from './src/host/agent-inject.js'
import { DEFAULT_REAP_MIN_COUNT } from './src/host/reclaim.js'
import { pruneSpill, spillStale } from './src/host/spill.js'
import { readVolumeUsage } from './src/host/usage.js'
import { createUsageSnapshot } from './src/host/usage-snapshot.js'

/**
 * dsh-tmp-memdisk — 让 DSH 对 /private/var 的临时写入落到受监管的内存盘。
 *
 * 三件事：
 *   1. 重定向：把 DSH 进程的 TMPDIR/TMP/TEMP 指到内存盘，之后 DSH 自己
 *      （以及它派生的子进程）的 os.tmpdir() 都落在内存盘上。
 *   2. 收割：仍然出现在原临时目录里的 dsh-* 目录，超过时限就搬到磁盘溢出
 *      目录，并写一份 JSON 报告。这是唯一能覆盖"不认 TMPDIR"的写入的办法。
 *   3. 水位监管：内存盘用到阈值时按用户配置处理 —— 交给所选模型分析并清理，
 *      或（默认）整盘落盘。阈值、模型与是否通知都在插件配置页里实时修改。
 *
 * 明确做不到的：无法在文件系统层拦截任意写入。内核不支持，插件也不能改
 * syscall。所以策略是"能导流的导流，导不走的全量收割"，加一层水位监管。
 */

export { Config }

/**
 * webServer 必须是硬依赖：apply() 里的 registerRoutes() 读 `ctx.webServer`
 * 注册配置页的状态/动作接口。Cordis 对未声明 inject 的服务属性会抛
 * "cannot get property ... without inject"；routes.js 里的 try/catch 会把
 * 它吞成"没有 webServer 服务"，于是三条路由静默不注册，配置页请求
 * /dsh-tmp-memdisk/state 就得到 404。声明后服务 ready 时 fiber 才激活 apply。
 */
export const inject = ['webServer']

/**
 * 插件自有数据目录：$DSH_HOME/plugins/dsh-tmp-memdisk/
 * 与其它 DSH 插件（analytics.json、config.yml 等）的落盘位置保持一致。
 */
const PLUGIN_DATA = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugins', DATA_DIR_NAME)

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')

/**
 * 写一份事件报告。报告失败绝不能影响宿主。
 * @param {string} reportDir
 * @param {string} event
 * @param {object} [extra]
 */
function note(reportDir, event, extra = {}) {
  try {
    mkdirSync(reportDir, { recursive: true })
    const file = join(reportDir, `plugin-${stamp()}-${event}.json`)
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), event, ...extra }, null, 2) + '\n')
  } catch {
    /* 报告失败不能影响宿主 */
  }
}

/** 配置里没写路径时按 $DSH_HOME 推导。 */
function resolveDirs(cfg) {
  return {
    guardScript: cfg.guardScript || join(PLUGIN_DATA, 'daemon', 'tmpguard.sh'),
    spillRoot: cfg.spillRoot || join(PLUGIN_DATA, 'spill'),
    reportDir: cfg.reportDir || join(PLUGIN_DATA, 'logs'),
  }
}

function guardScript(dirs) {
  return existsSync(dirs.guardScript) ? dirs.guardScript : null
}

function runGuard(dirs, args = ['once']) {
  const script = guardScript(dirs)
  if (!script) return
  execFile('/bin/bash', [script, ...args], { timeout: 60_000 }, () => {
    /* 守护自己会写日志；这里只等它跑完 */
  })
}

function volumeReady(cfg) {
  try {
    return existsSync(cfg.mount) && statSync(cfg.mount).isDirectory()
  } catch {
    return false
  }
}

/** 把 DSH 进程的临时目录重定向到内存盘；返回还原函数 */
function redirectProcessTmp(cfg, dirs, reportDir, original) {
  if (!cfg.redirectProcessTmp) return { applied: false, restore() {} }
  if (!volumeReady(cfg)) {
    runGuard(dirs, ['create'])
    if (!volumeReady(cfg)) {
      note(reportDir, 'redirect-skipped', { reason: 'mount-unavailable', mount: cfg.mount })
      return { applied: false, restore() {} }
    }
  }
  const before = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }
  process.env.TMPDIR = cfg.mount
  process.env.TMP = cfg.mount
  process.env.TEMP = cfg.mount
  note(reportDir, 'redirect-applied', {
    original: original ?? null,
    now: tmpdir(),
    mount: cfg.mount,
  })
  return {
    applied: true,
    restore() {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    },
  }
}

/** 收割原临时目录里超龄的 dsh-* 目录 */
function reap(cfg, reportDir, originalTmp) {
  if (!originalTmp || !existsSync(originalTmp)) return { moved: 0 }
  const cutoff = Date.now() - cfg.reapAgeMinutes * 60_000
  let entries
  try {
    entries = readdirSync(originalTmp)
  } catch {
    return { moved: 0 }
  }

  const targets = entries.filter((name) => {
    if (!name.startsWith(cfg.reapPrefix)) return false
    try {
      const st = statSync(join(originalTmp, name))
      return st.isDirectory() && st.mtimeMs < cutoff
    } catch {
      return false
    }
  })
  if (targets.length === 0) return { moved: 0 }

  const dest = join(cfg.spillRoot || join(PLUGIN_DATA, 'spill'), `${stamp()}-plugin`)
  let moved = 0
  try {
    mkdirSync(dest, { recursive: true })
  } catch {
    return { moved: 0 }
  }
  for (const name of targets) {
    try {
      renameSync(join(originalTmp, name), join(dest, name))
      moved += 1
    } catch {
      /* 正在被写的目录会失败；下一轮再试 */
    }
  }
  if (moved > 0) {
    note(reportDir, 'reaped', { from: originalTmp, to: dest, moved, candidates: targets.length })
  }
  return { moved }
}

/**
 * @param {object} ctx Cordis 上下文
 * @param {object} [config] 插件行配置
 * @param {{ execFileSync?: Function, existsSync?: Function, statSync?: Function }} [deps]
 *   只为测试注入；生产环境走真实实现。Cordis 只传前两个参数，第三个可安全缺省。
 */
export function apply(ctx, config = {}, deps = {}) {
  const raw = config ?? {}
  const configuredMount = resolveConfig(raw).mount

  /**
   * 重启后靠 DSHTmp 前缀把已有的内存盘接回来。
   *
   * 为什么要在重定向之前同步做：`getConfig()` 的设备用量、水位判定、清理动作全都
   * 以 `mount` 为准，一旦 `TMPDIR` 指过去而 cfg.mount 还指着别处，监管就会盯错卷。
   * 所以这里先把挂载点定下来，`getConfig()` 之后一律返回实际在用的那个。
   */
  /**
   * 平台探测 + 驱动选择：一次算好，后面状态接口与创建都走同一个 dispatcher。
   * 注入 darwin 的现成实现，保证 macOS 行为与以前逐字一致；Linux/Windows 走各自驱动。
   */
  const dispatcher = createDispatcher({
    darwinCollect: collectMemdisks,
    darwinCreate: createMemdisk,
    darwinLimits: memdiskLimits,
  })
  const adoption = dispatcher.platform === 'darwin'
    ? resolveStartupMount({
      mount: configuredMount,
      execFileSync: deps.execFileSync,
      existsSync: deps.existsSync,
      statSync: deps.statSync,
    })
    : dispatcher.resolveStartupMount({ mount: configuredMount })
  const activeMount = adoption.mount
  const getConfig = () => ({ ...resolveConfig(raw), mount: activeMount })
  const initial = getConfig()
  // 目录来自普通字段（改了要重载），这里解析一次即可。
  const dirs = resolveDirs(initial)
  // 在重定向之前记下 DSH 原本的临时目录，收割时要用
  const originalTmp = process.env.TMPDIR || tmpdir()

  const ensureVolume = async () => {
    const cfg = getConfig()
    if (volumeReady(cfg)) return true
    runGuard(dirs, ['create'])
    return volumeReady(cfg)
  }

  /**
   * 侧栏那一行用的轻量快照（只 statfs）。
   *
   * 名字来源按可靠度排：启动时"按前缀接回"的卷名 > 清点里观察到的同名挂载点 >
   * 挂载点最后一段。清点结果不额外去跑：buildState 本来就会清点，顺手喂进来
   * 即可，侧栏的轮询路径上永远不起子进程。
   */
  const usageSnapshot = createUsageSnapshot({
    readUsage: readVolumeUsage,
    target: () => ({ mount: activeMount, name: typeof adoption.name === 'string' ? adoption.name : '' }),
  })

  const engine = createEngine({
    ctx,
    getConfig,
    dirs,
    note: (event, extra) => note(dirs.reportDir, event, extra),
    ensureVolume,
    getMounts: () => ({ configured: configuredMount, active: activeMount }),
    // 让引擎按运行环境自动选 memdisk 工具：macOS=hdiutil，Linux=tmpfs，Windows=ImDisk。
    probe: {
      collectMemdisks: (opts) => dispatcher.collect(opts),
      createMemdisk: (opts) => dispatcher.create(opts),
    },
  })

  /**
   * 容量激增提示：定时器里拿不到「造成写入的 Agent」（initiator scope 是
   * process-local 的），所以登记所有活跃 Agent，激增时统一注入。
   * 用 agent/created / agent/disposed 维护名单，插件卸载时全部解绑。
   */
  const notifier = createAgentNotifier({ ctx })
  const detachLifecycle = notifier.attachLifecycle()
  const surge = createSurgeDetector({
    deltaMb: initial.surgeDeltaMb,
    cooldownMinutes: initial.surgeCooldownMinutes,
    enabled: initial.injectOnSurge,
  })

  /** 把激增结果转换成给模型的提醒文本；不要求模型立刻停下手里的工作。 */
  const surgeText = (result) =>
    `刚才内存盘用量在短时间内增加了 ${result.deltaMb}MB（当前已用 ${result.usedMb}MB）。` +
    '如果这是测试或构建产生的临时文件，请在完成当前任务后清理它们，不要把测试产物留在工作区或临时目录里。'

  /** 一轮：同步守护阈值 → 水位决策（AI 或落盘）→ 收割原临时目录。 */
  const tick = async () => {
    const cfg = getConfig()
    try {
      const sync = syncGuardConf(dirs, cfg)
      if (sync.changed.length > 0) {
        note(dirs.reportDir, 'guard-conf-synced', { conf: sync.path, changed: sync.changed })
      }
      if (sync.warnings.length > 0) {
        note(dirs.reportDir, 'guard-conf-warning', { conf: sync.path, warnings: sync.warnings })
      }
      await engine.evaluate()
      reap(cfg, dirs.reportDir, originalTmp)
      // 收割内存盘本体：残留是别人写的（一次测试跑完留上百个目录），
      // 水位可能长期 20% 永远等不到排水，所以按年龄攒够一批就清。
      const reaped = await spillStale({
        mount: cfg.mount,
        spillRoot: dirs.spillRoot,
        ageMinutes: cfg.reapAgeMinutes,
        minCount: DEFAULT_REAP_MIN_COUNT,
        reason: 'reap',
      })
      if (reaped.moved > 0) note(dirs.reportDir, 'volume-reaped', { moved: reaped.moved, staleCount: reaped.staleCount, dest: reaped.dest })
      // 溢出目录只增不减会把系统盘慢慢吃掉：按保质期 + 总量上限清。
      const pruned = await pruneSpill({ spillRoot: dirs.spillRoot })
      if (pruned.removed > 0) note(dirs.reportDir, 'spill-pruned', { ...pruned })

      // 激增检测独立于清理阈值：还没到 90% 也可能是一次大写入。
      // 三个开关都是 volatile，每轮现读后重整检测器。
      surge.configure({
        deltaMb: cfg.surgeDeltaMb,
        cooldownMinutes: cfg.surgeCooldownMinutes,
        enabled: cfg.injectOnSurge,
      })
      const usage = await readVolumeUsage(cfg.mount)
      if (usage.mounted) {
        const result = surge.observe({ usedMb: usage.usedMb })
        if (result.surge) {
          const injected = notifier.injectAll({ text: surgeText(result) })
          note(dirs.reportDir, 'surge-injected', {
            deltaMb: result.deltaMb,
            usedMb: result.usedMb,
            agents: injected,
          })
        }
      }
    } catch (err) {
      note(dirs.reportDir, 'tick-failed', { error: String(err && err.message ? err.message : err) })
    }
  }

  ctx.effect(() => {
    if (adoption.source === 'adopted') {
      note(dirs.reportDir, 'memdisk-adopted', {
        configured: configuredMount,
        active: activeMount,
        name: adoption.name,
        reason: 'name-prefix',
      })
    }
    const redirect = redirectProcessTmp(initial, dirs, dirs.reportDir, originalTmp)
    // 激活时先对齐守护的水位：守护默认 80% 强制排水，会在用户阈值之前动手。
    const sync = syncGuardConf(dirs, initial)
    if (sync.changed.length > 0) {
      note(dirs.reportDir, 'guard-conf-synced', { conf: sync.path, changed: sync.changed })
    }
    if (sync.warnings.length > 0) {
      note(dirs.reportDir, 'guard-conf-warning', { conf: sync.path, warnings: sync.warnings })
    }
    const unregister = registerRoutes({
      ctx,
      // 配置页的状态快照顺手把内存盘名喂给侧栏快照：两边读的是同一份清点，
      // 不必为了一次取名再跑一遍 hdiutil / ImDisk。
      buildState: async () => {
        const state = await engine.buildState()
        const memdisks = state !== null && typeof state === 'object' ? state.memdisks : null
        if (memdisks !== null && typeof memdisks === 'object') usageSnapshot.observe(memdisks.volumes)
        return state
      },
      runOnce: () => engine.evaluate({ manual: true }),
      clearSpill: () => engine.clearSpill(),
      cleanSpill: () => engine.cleanupSpilledWithAi(),
      createVolume: (options) => engine.createVolume(options),
      usage: () => usageSnapshot.snapshot(),
      logger: ctx.logger ?? undefined,
    })
    const timer = setInterval(() => {
      void tick()
    }, Math.max(15, initial.intervalSeconds) * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    // 插件加载后立刻跑一轮，别等第一个周期
    const kickoff = setTimeout(() => {
      void tick()
    }, 5_000)
    if (typeof kickoff.unref === 'function') kickoff.unref()

    return () => {
      clearInterval(timer)
      clearTimeout(kickoff)
      if (typeof unregister === 'function') unregister()
      detachLifecycle()
      notifier.dispose()
      redirect.restore()
      note(dirs.reportDir, 'plugin-unloaded', { restored: redirect.applied })
    }
  })
}
