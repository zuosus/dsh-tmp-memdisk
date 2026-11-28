/**
 * 模型调用与删除执行。
 *
 * 两件互不相干的事放在一起，因为它们共同构成"AI 清理"这条路的整体：先问模型
 * 该删什么（`requestCleanupPlan`），再照它的回答删（`executeDeletions`）。
 *
 * 安全边界都在这里：
 *   * 提示词只喂一级条目名，模型只能从白名单里挑（解析层再过滤一次）；
 *   * 删除前逐个校验名字，拒绝路径分隔符与 `..`，杜绝目录穿越；
 *   * 删除只发生在挂载点的一级，不递归进别人指的方向；
 *   * 受保护的元数据目录永不参与。
 *
 * 这一层"绝不抛"：模型超时、回答胡写、流中途断掉，全部转成 `{ ok: false }`
 * 让上层退回落盘——把内存盘留给 ENOSPC 会直接打断用户正在跑的构建。
 */

import { lstat, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { AI_MAX_DELETIONS, AI_TIMEOUT_MS, isProtectedEntry } from './contract.js'
import { buildPrompt, parseReply } from './policy.js'
import { readVolumeUsage } from './usage.js'

/** 把任意异常压成一行文本放进 error 字段。 */
function reasonText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/** 超时值：非法或非正数回落到契约默认值。 */
function resolveTimeout(timeoutMs) {
  const value = Number(timeoutMs)
  return Number.isFinite(value) && value > 0 ? Math.round(value) : AI_TIMEOUT_MS
}

/**
 * 问所选模型"该删哪些"。
 *
 * @param {object} options
 * @param {object} options.llm DSH 的 llm 服务（需要 `stream`）
 * @param {{ provider?: string, model?: string } | null} options.selection 已解析好的模型
 * @param {import('./contract.js').VolumeUsage} options.usage 当前水位
 * @param {import('./contract.js').VolumeEntry[]} options.entries 一级条目
 * @param {number} [options.timeoutMs] 总超时，默认契约里的 AI_TIMEOUT_MS
 * @param {string} [options.prompt] 显式提示词；缺省按内存盘用量与条目构造
 * @returns {Promise<{ ok: true, deletions: string[], rationale: string } | { ok: false, error: string }>}
 */
export async function requestCleanupPlan({ llm, selection, usage, entries, timeoutMs, prompt } = {}) {
  try {
    return await plan({ llm, selection, usage, entries, timeoutMs, prompt })
  } catch (error) {
    return { ok: false, error: 'internal:' + reasonText(error) }
  }
}

/** requestCleanupPlan 的主体；外层只负责兜住意外异常。 */
async function plan({ llm, selection, usage, entries, timeoutMs, prompt: promptOverride }) {
  if (!llm || typeof llm.stream !== 'function') return { ok: false, error: 'no-llm' }

  const provider = selection && typeof selection.provider === 'string' ? selection.provider : ''
  const model = selection && typeof selection.model === 'string' ? selection.model : ''
  if (provider === '' || model === '') return { ok: false, error: 'no-model' }

  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.name === 'string') : []
  const allowedNames = list.map((entry) => entry.name)

  let prompt
  if (typeof promptOverride === 'string' && promptOverride.trim() !== '') {
    // 手动清理落盘文件有自己的一套提示词：对象是磁盘溢出目录，不是内存盘。
    prompt = promptOverride
  } else {
    try {
      prompt = buildPrompt({ usage, entries: list, maxDeletions: AI_MAX_DELETIONS })
    } catch (error) {
      return { ok: false, error: 'prompt:' + reasonText(error) }
    }
  }

  // AbortController + 定时器：模型卡住时靠 signal 打断流，别让定时器自己卡死
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), resolveTimeout(timeoutMs))
  let text = ''
  let finishKind = ''
  try {
    const stream = llm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (controller.signal.aborted) break
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        continue
      }
      if (chunk.type === 'finish') {
        const kind = chunk.reason && typeof chunk.reason.kind === 'string' ? chunk.reason.kind : ''
        finishKind = kind === '' ? 'none' : kind
        break
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) return { ok: false, error: 'stream:' + reasonText(error) }
  } finally {
    clearTimeout(timer)
  }

  if (controller.signal.aborted) return { ok: false, error: 'timeout' }
  // 契约只认 stop：error / length / 没给 finish 一律当失败，宁可退回落盘
  if (finishKind !== 'stop') return { ok: false, error: 'finish:' + (finishKind === '' ? 'none' : finishKind) }

  try {
    const parsed = parseReply(text, { allowedNames, maxDeletions: AI_MAX_DELETIONS })
    return {
      ok: true,
      deletions: Array.isArray(parsed?.deletions) ? parsed.deletions : [],
      rationale: typeof parsed?.rationale === 'string' ? parsed.rationale : '',
    }
  } catch (error) {
    return { ok: false, error: 'parse:' + reasonText(error) }
  }
}

/**
 * 校验一个模型给的名字能不能删：只允许挂载点下的一级普通名字。
 * @param {unknown} name
 * @returns {string | null} 合法时返回名字，否则 null
 */
function safeName(name) {
  if (typeof name !== 'string') return null
  const trimmed = name.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return null
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return null
  if (isProtectedEntry(trimmed)) return null
  return trimmed
}

/**
 * 执行删除。只删 `mount` 下一级、名字在 `names` 里、且不在保护名单中的条目。
 *
 * @param {{ mount?: string, names?: string[] }} options
 * @returns {Promise<{ deleted: string[], freedMb: number, failed: string[] }>}
 *   `freedMb` 用删除前后 statfs 的已用量差值量，抹掉负数。
 */
export async function executeDeletions({ mount, names } = {}) {
  const empty = { deleted: [], freedMb: 0, failed: [] }
  if (typeof mount !== 'string' || mount === '') return empty

  const requested = Array.isArray(names) ? names : []
  const accepted = []
  const failed = []
  for (const name of requested) {
    const safe = safeName(name)
    if (safe === null) {
      failed.push(typeof name === 'string' ? name : String(name))
      continue
    }
    if (!accepted.includes(safe)) accepted.push(safe)
  }
  if (accepted.length === 0) return { deleted: [], freedMb: 0, failed }

  const before = await readVolumeUsage(mount)
  const deleted = []
  for (const name of accepted) {
    const target = join(mount, name)
    let present = false
    try {
      await lstat(target)
      present = true
    } catch {
      present = false
    }
    if (!present) {
      failed.push(name)
      continue
    }
    try {
      await rm(target, { recursive: true, force: true })
      deleted.push(name)
    } catch {
      failed.push(name)
    }
  }

  const after = await readVolumeUsage(mount)
  const freedMb = before.mounted && after.mounted ? Math.max(0, before.usedMb - after.usedMb) : 0
  return { deleted, freedMb, failed }
}
