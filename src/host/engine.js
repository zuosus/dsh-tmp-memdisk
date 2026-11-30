/**
 * 清理引擎：把"水位 → 决策 → 动作"这一条链路收在一处，供定时器和 HTTP 接口共用。
 *
 * 三种结局，按用户选择走：
 *   * 未越过阈值 / 卷不在 → 什么都不做；
 *   * 打开了 AI 清理 → 把条目清单交给所选模型，按它返回的白名单删除；
 *   * 关闭 AI 清理 → 整盘落盘（保守：数据只是搬到磁盘，不丢）。
 *
 * AI 调用失败时同样退回落盘：落盘是无损兜底，而把内存盘留给 ENOSPC 会直接
 * 打断正在跑的构建。
 */

import { join } from 'node:path'

import { AI_TIMEOUT_MS, ENTRY_LIMIT } from './contract.js'
import { parseModelChoice } from './config.js'
import { decideAction } from './policy.js'
import { countReports, listVolumeEntries, readSpillStats, readVolumeUsage } from './usage.js'
import { spillStale, spillVolume } from './spill.js'
import { cleanupSpilledWithAi as runSpillAiCleanup } from './spill-ai.js'
import { executeDeletions, requestCleanupPlan } from './ai.js'
import { notifyUser } from './notify.js'
import { collectMemdisks, createMemdisk } from './memdisk.js'

/** 安全地取一个可选服务，缺失时给 undefined 而不是让插件起不来。 */
function service(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/** 用户当前选择的模型（DSH 的默认模型服务），缺失时为 null。 */
function currentSelection(ctx) {
  const service_ = service(ctx, 'agentDefaultModel')
  try {
    const selection = service_?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch {
    /* 缺服务或读取失败都按"没有当前选择"处理 */
  }
  return null
}

/**
 * 本轮实际使用的模型：配置里固定了就按配置，否则跟随用户当前选择。
 * @param {{ aiCleanupModel: string }} cfg
 * @param {object} ctx
 * @returns {{ provider: string, model: string } | null}
 */
export function resolveSelection(cfg, ctx) {
  return parseModelChoice(cfg.aiCleanupModel) ?? currentSelection(ctx)
}

/**
 * 建一个引擎。
 * @param {object} options
 * @param {object} options.ctx 插件上下文（用来取 llm / agentDefaultModel / webServer）
 * @param {() => object} options.getConfig 每轮现读配置（volatile 字段要现读）
 * @param {{ spillRoot: string, reportDir: string }} options.dirs 已解析的目录
 * @param {(event: string, extra?: object) => void} options.note 写一份 JSON 报告
 * @param {() => Promise<boolean>} options.ensureVolume 确保内存盘在（缺失时尝试建）
 * @param {{ readUsage?: Function, listEntries?: Function, collectMemdisks?: Function, createMemdisk?: Function }} [options.probe]
 *   用量与条目清单的读取方式。默认读真实文件系统；测试注入确定值，这样判定
 *   逻辑不依赖"跑测试时 TMPDIR 落在多满的盘上"。
 */
export function createEngine({ ctx, getConfig, dirs, note, ensureVolume, getMounts, probe = {} }) {
  /** @type {object | null} 最近一次评估结果，供状态接口读取 */
  let lastRun = null
  const readUsage = typeof probe.readUsage === 'function' ? probe.readUsage : readVolumeUsage
  const listEntries = typeof probe.listEntries === 'function' ? probe.listEntries : listVolumeEntries
  const scanMemdisks = typeof probe.collectMemdisks === 'function' ? probe.collectMemdisks : collectMemdisks
  /** 配置的挂载点与真正在用的挂载点（按 DSHTmp 前缀接回已有卷时两者不同）。 */
  const readMounts = (cfg) => {
    if (typeof getMounts === 'function') {
      try {
        const mounts = getMounts()
        if (mounts && typeof mounts.active === 'string') {
          return { configured: typeof mounts.configured === 'string' ? mounts.configured : mounts.active, active: mounts.active }
        }
      } catch {
        /* 读不到就退回配置值 */
      }
    }
    return { configured: cfg.mount, active: cfg.mount }
  }
  const makeMemdisk = typeof probe.createMemdisk === 'function' ? probe.createMemdisk : createMemdisk

  async function guardVolume(cfg) {
    if (typeof ensureVolume !== 'function') return true
    try {
      return (await ensureVolume()) === true
    } catch {
      return false
    }
  }

  async function runSpill(cfg, reason, usage, extra = {}) {
    // 只搬陈旧条目：整盘搬走会打断正在跑的构建/测试（见 LESSONS 2026-12-01）。
    const spilled = await spillStale({
      mount: cfg.mount,
      spillRoot: dirs.spillRoot,
      ageMinutes: cfg.reapAgeMinutes,
      minCount: 1,
      reason,
    })
    const result = {
      at: new Date().toISOString(),
      action: spilled.moved > 0 ? 'spill' : 'none',
      // 越线却一个陈旧条目都没有：这是「全都是新鲜写入，可能正在构建」，
      // 必须单独给一个理由码，否则用户只会看到「什么都没发生」。
      reason: spilled.moved > 0 ? reason : 'no-stale',
      pct: usage.pct,
      freedMb: Math.max(0, Math.round(spilled.spilledMb || 0)),
      deleted: 0,
      dest: spilled.dest || '',
      error: null,
      ...extra,
    }
    note('cleanup-spill', { ...result, moved: spilled.moved, staleCount: spilled.staleCount })
    if (cfg.notifyOnCleanup) {
      await notifyUser({
        title: result.action === 'spill' ? '临时目录守卫：已保存到硬盘' : '临时目录守卫：暂无可搬内容',
        message: result.action === 'spill'
          ? `内存盘已用 ${usage.pct}%：${result.freedMb}MB 已从内存盘转存到硬盘`
          : `内存盘已用 ${usage.pct}%，但内容都是新鲜的（可能正在构建/测试），本轮不搬以免打断它`,
      })
    }
    return result
  }

  async function runAi(cfg, usage) {
    const selection = resolveSelection(cfg, ctx)
    if (!selection) {
      // 没有可用模型就不猜：直接落盘，并说明为什么。
      return runSpill(cfg, 'ai-no-model', usage)
    }
    const llm = service(ctx, 'llm')
    const entries = await listEntries(cfg.mount, { limit: ENTRY_LIMIT })
    const plan = await requestCleanupPlan({
      llm,
      selection,
      usage,
      entries,
      timeoutMs: AI_TIMEOUT_MS,
    })
    if (!plan.ok) {
      note('cleanup-ai-failed', { pct: usage.pct, model: selection, error: plan.error })
      return runSpill(cfg, `ai-failed:${plan.error}`, usage, { model: selection })
    }
    const applied = await executeDeletions({ mount: cfg.mount, names: plan.deletions })
    const after = await readUsage(cfg.mount)
    const result = {
      at: new Date().toISOString(),
      action: 'ai',
      reason: 'threshold-ai',
      pct: usage.pct,
      pctAfter: after.pct,
      freedMb: Math.max(0, Math.round(applied.freedMb || 0)),
      deleted: applied.deleted.length,
      dest: '',
      error: null,
      model: selection,
      rationale: plan.rationale || '',
    }
    note('cleanup-ai', { ...result, deletedNames: applied.deleted, failed: applied.failed })
    if (cfg.notifyOnCleanup) {
      await notifyUser({
        title: 'tmpguard 已清理',
        message: after.mounted
          ? `内存盘 ${usage.pct}% → ${after.pct}%，删除 ${result.deleted} 项，腾出 ${result.freedMb}MB`
          : `已删除 ${result.deleted} 项，腾出 ${result.freedMb}MB`,
      })
    }
    return result
  }

  /**
   * 手动用配置好的模型调查并清理磁盘溢出目录。
   *
   * 具体流程在 spill-ai.js：这里只负责把「每轮现读配置、模型选择、报告与通知」
   * 接进去，保持引擎对外的形状不变。
   */
  async function cleanupSpilledWithAi() {
    return runSpillAiCleanup({
      getConfig,
      dirs,
      note,
      ctx,
      service,
      resolveSelection,
    })
  }

  /**
   * 跑一轮评估。`manual` 为 true 时即使没到阈值也返回结果（但不动手）。
   * @param {{ manual?: boolean }} [options]
   */
  async function evaluate({ manual = false } = {}) {
    const cfg = getConfig()
    const usage = await readUsage(cfg.mount)
    const decision = decideAction({
      pct: usage.pct,
      aiCleanup: cfg.aiCleanup,
      thresholdPct: cfg.aiCleanupThresholdPct,
      mounted: usage.mounted,
    })
    if (decision.action === 'none') {
      lastRun = {
        at: new Date().toISOString(),
        action: 'none',
        reason: decision.reason,
        pct: usage.pct,
        freedMb: 0,
        deleted: 0,
        error: null,
        manual,
      }
      return lastRun
    }
    const ready = await guardVolume(cfg)
    if (!ready) {
      lastRun = {
        at: new Date().toISOString(),
        action: 'none',
        reason: 'mount-unavailable',
        pct: usage.pct,
        freedMb: 0,
        deleted: 0,
        error: null,
        manual,
      }
      note('cleanup-skipped', { reason: 'mount-unavailable', mount: cfg.mount, pct: usage.pct })
      return lastRun
    }
    try {
      lastRun = decision.action === 'ai' ? await runAi(cfg, usage) : await runSpill(cfg, decision.reason, usage)
    } catch (err) {
      const message = String(err && err.message ? err.message : err)
      lastRun = {
        at: new Date().toISOString(),
        action: decision.action,
        reason: 'failed',
        pct: usage.pct,
        freedMb: 0,
        deleted: 0,
        error: message,
      }
      note('cleanup-failed', { action: decision.action, error: message, pct: usage.pct })
      if (cfg.notifyOnCleanup) {
        await notifyUser({ title: 'tmpguard 清理失败', message: message.slice(0, 180) })
      }
    }
    return lastRun
  }

  /** 汇总一份状态快照给配置页。任何子项失败都不该让整个快照失败。 */
  async function buildState() {
    const cfg = getConfig()
    const usage = await readUsage(cfg.mount)
    const [spill, reports] = await Promise.all([
      readSpillStats(dirs.spillRoot).catch(() => ({ spillMb: 0, spillEntries: 0 })),
      countReports(dirs.reportDir).catch(() => 0),
    ])
    const models = await listModelCatalog(ctx)
    const fallback = currentSelection(ctx)
    const chosen = resolveSelection(cfg, ctx)
    // 内存盘清点失败也不能让整个状态接口 500：给一份带错误码的空表。
    const mounts = readMounts(cfg)
    const memdisks = await scanMemdisks({
      mount: mounts.configured,
      activeMount: mounts.active,
      confPath: dirs.guardScript ? dirs.guardScript.replace(/tmpguard\.sh$/, 'tmpguard.conf') : '',
      registryPath: join(dirs.reportDir, '..', 'memdisks.json'),
      usageOf: readUsage,
    }).catch((error) => ({
      supported: false,
      error: String(error && error.message ? error.message : error),
      volumes: [],
      others: 0,
      configuredMount: mounts.configured,
      activeMount: mounts.active,
      adopted: false,
      configuredMounted: false,
      limits: { minMb: 64, maxMb: 16 * 1024, defaultMb: 2000 },
      registryPath: '',
    }))
    return {
      at: new Date().toISOString(),
      usage,
      policy: {
        aiCleanup: cfg.aiCleanup,
        thresholdPct: cfg.aiCleanupThresholdPct,
        model: chosen ?? { provider: '', model: '' },
        configuredModel: cfg.aiCleanupModel,
        notify: cfg.notifyOnCleanup,
      },
      guard: {
        mounted: usage.mounted,
        spillMb: spill.spillMb,
        spillEntries: spill.spillEntries,
        reports,
      },
      models,
      memdisks,
      defaultSelection: fallback,
      lastRun,
    }
  }

  /** 按用户指定容量创建一块本插件管理的 memdisk。 */
  async function createVolume({ sizeMb, name } = {}) {
    const cfg = getConfig()
    const mounts = readMounts(cfg)
    const limits = await scanMemdisks({ mount: mounts.configured }).then((state) => state.limits).catch(() => null)
    const options = {
      sizeMb,
      name,
      mount: mounts.configured,
      registryPath: join(dirs.reportDir, '..', 'memdisks.json'),
      limits: limits ?? undefined,
    }
    const result = await makeMemdisk(options)
    note('memdisk-created', { requested: sizeMb, name: name ?? '', result })
    return result
  }

  /** 清空磁盘溢出目录。 */
  async function clearSpill() {
    const before = await readSpillStats(dirs.spillRoot).catch(() => ({ spillMb: 0, spillEntries: 0 }))
    let cleared = 0
    try {
      cleared = await clearTopLevel(dirs.spillRoot)
    } catch {
      cleared = 0
    }
    const after = await readSpillStats(dirs.spillRoot).catch(() => ({ spillMb: 0, spillEntries: 0 }))
    note('spill-cleared', { cleared, freedMb: Math.max(0, before.spillMb - after.spillMb) })
    return { cleared, freedMb: Math.max(0, before.spillMb - after.spillMb) }
  }

  return {
    evaluate,
    buildState,
    createVolume,
    clearSpill,
    cleanupSpilledWithAi,
    get lastRun() {
      return lastRun
    },
  }
}

/**
 * 删掉一个目录下的全部一级条目（用于清空溢写目录）。返回删除的条目数。
 * @param {string} directory
 * @returns {Promise<number>}
 */
async function clearTopLevel(directory) {
  if (typeof directory !== 'string' || directory === '') return 0
  const { readdir, rm } = await import('node:fs/promises')
  let names = []
  try {
    names = await readdir(directory)
  } catch {
    return 0
  }
  let cleared = 0
  for (const name of names) {
    try {
      await rm(`${directory}/${name}`, { recursive: true, force: true })
      cleared += 1
    } catch {
      /* 删不掉的留给下一轮 */
    }
  }
  return cleared
}

/**
 * 列模型目录时的缓存：适配器的 listModels 可能要访问端点，配置页每 15 秒
 * 轮询一次不该反复打网络。缓存 5 分钟，按 llm 服务实例分开（WeakMap），
 * 这样换了服务实现或在不同上下文里取值都不会读到上一次的目录。
 */
const catalogCache = new WeakMap()
const CATALOG_TTL_MS = 5 * 60_000

/** 给一个可能挂住的 promise 加超时，超时就当失败。 */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })
}

/**
 * 列出 DSH 里已注册的模型，供配置页的下拉使用。带缓存与单 provider 超时：
 * 一个没响应的端点不该让配置页空白。
 * @param {object} ctx
 * @returns {Promise<Array<{ provider: string, providerName: string, model: string, name: string }>>}
 */
export async function listModelCatalog(ctx) {
  const llm = service(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function') return []
  const now = Date.now()
  const cached = catalogCache.get(llm)
  if (cached !== undefined && now - cached.at < CATALOG_TTL_MS) return cached.models
  const out = []
  let providers = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    providers = []
  }
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string') continue
    const models = await withTimeout(llm.listModels(provider.id), 4_000, [])
    if (!Array.isArray(models)) continue
    for (const model of models) {
      if (!model || typeof model.id !== 'string') continue
      out.push({
        provider: provider.id,
        providerName: typeof provider.name === 'string' ? provider.name : provider.id,
        model: model.id,
        name: typeof model.name === 'string' ? model.name : model.id,
      })
    }
  }
  if (out.length > 0) catalogCache.set(llm, { at: now, models: out })
  return out
}

