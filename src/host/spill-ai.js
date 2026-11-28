/**
 * 手动 AI 清理磁盘溢出目录。
 *
 * 自动清理只看内存盘；已经溢写到磁盘的临时文件仍然占着磁盘。这个模块把
 * 「列清单 → 问模型 → 删点名条目 → 写报告 / 通知」收在一处，由引擎的方法
 * 与配置页按钮共用。
 *
 * 与自动清理的差别：
 *   * 不看水位，用户点按钮就执行；
 *   * 模型看到的是 `spillRoot/<桶>/<条目>` 相对名，删除前由 spill.js 再校验；
 *   * 模型回答空清单是合法结果（没有可安全删除的条目），不算失败。
 */

import { AI_MAX_DELETIONS, AI_TIMEOUT_MS, ENTRY_LIMIT } from './contract.js'
import { buildSpillPrompt } from './policy.js'
import { listSpillEntries, readSpillStats } from './usage.js'
import { executeSpillDeletions } from './spill.js'
import { requestCleanupPlan } from './ai.js'
import { notifyUser } from './notify.js'

/**
 * 跑一轮手动清理。
 *
 * @param {object} options
 * @param {() => object} options.getConfig 每轮现读配置
 * @param {{ spillRoot: string }} options.dirs 已解析目录
 * @param {(event: string, extra?: object) => void} options.note 写报告
 * @param {object} options.ctx 插件上下文
 * @param {(cfg: object, ctx: object) => object | null} options.resolveSelection 模型选择
 * @param {(ctx: object, name: string) => object | undefined} options.service 可选服务
 * @returns {Promise<object>}
 */
export async function cleanupSpilledWithAi({ getConfig, dirs, note, ctx, resolveSelection, service }) {
  const cfg = getConfig()
  const selection = resolveSelection(cfg, ctx)
  const result = {
    at: new Date().toISOString(),
    action: 'spill-ai',
    reason: 'manual',
    pct: null,
    freedMb: 0,
    deleted: 0,
    dest: '',
    error: null,
    model: selection,
    rationale: '',
    entries: 0,
    prunedBuckets: 0,
  }

  if (!selection) {
    note('cleanup-spill-ai-failed', { reason: 'no-model' })
    if (cfg.notifyOnCleanup) {
      await notifyUser({ title: 'tmpguard 落盘清理失败', message: '没有可用的清理模型' })
    }
    return { ...result, error: 'no-model' }
  }

  const before = await readSpillStats(dirs.spillRoot).catch(() => ({ spillMb: 0, spillEntries: 0 }))
  const entries = await listSpillEntries(dirs.spillRoot, { limit: ENTRY_LIMIT }).catch(() => [])
  if (entries.length === 0) {
    return { ...result, reason: 'spill-empty', entries: 0 }
  }

  const llm = service(ctx, 'llm')
  const prompt = buildSpillPrompt({
    spillRoot: dirs.spillRoot,
    totalMb: before.spillMb,
    entries,
    maxDeletions: AI_MAX_DELETIONS,
  })
  const plan = await requestCleanupPlan({
    llm,
    selection,
    usage: {},
    entries,
    timeoutMs: AI_TIMEOUT_MS,
    prompt,
  })
  if (!plan.ok && String(plan.error).startsWith('parse:') && String(plan.error).includes('empty')) {
    // 模型明确表示"没有可安全删除的条目"：空清单是合法回答，不是失败。
    const noop = {
      ...result,
      reason: 'spill-no-safe-entries',
      rationale: '模型没有点名可删的条目',
      entries: entries.length,
    }
    note('cleanup-spill-ai', { ...noop })
    return noop
  }
  if (!plan.ok) {
    note('cleanup-spill-ai-failed', { reason: plan.error, model: selection, entries: entries.length })
    if (cfg.notifyOnCleanup) {
      await notifyUser({
        title: 'tmpguard 落盘清理失败',
        message: String(plan.error).slice(0, 180),
      })
    }
    return { ...result, error: `ai-failed:${plan.error}`, entries: entries.length }
  }

  const applied = await executeSpillDeletions({ spillRoot: dirs.spillRoot, names: plan.deletions })
  const after = await readSpillStats(dirs.spillRoot).catch(() => ({ spillMb: 0, spillEntries: 0 }))
  const final = {
    ...result,
    reason: 'manual',
    freedMb: Math.max(0, before.spillMb - after.spillMb),
    deleted: applied.deleted.length,
    prunedBuckets: applied.prunedBuckets,
    rationale: plan.rationale || '',
    deletedNames: applied.deleted,
    failed: applied.failed,
    entries: entries.length,
    error: null,
  }
  note('cleanup-spill-ai', { ...final })
  if (cfg.notifyOnCleanup) {
    await notifyUser({
      title: 'tmpguard 已清理落盘文件',
      message: `删除 ${final.deleted} 项，腾出 ${final.freedMb}MB`,
    })
  }
  return final
}
