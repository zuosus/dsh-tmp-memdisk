/**
 * 清理策略：水位判决、交给模型的提示词、模型回答的解析。
 *
 * 全是纯函数，零 IO：不读文件、不调模型、不打日志，出错直接抛给调用方。
 * 只依赖 ./contract.js（它自己不 import 任何东西），所以测试能单独加载，
 * 装配层（index.js）与 ai.js 共用同一份判断，不会各写一套阈值规则。
 */

import { ACTION, AI_MAX_DELETIONS, ENTRY_LIMIT, THRESHOLD } from './contract.js'

/** 把阈值压回可接受区间并取整；非数字回落到默认值。 */
function clampThreshold(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return THRESHOLD.default
  return Math.min(THRESHOLD.max, Math.max(THRESHOLD.min, Math.round(number)))
}

/** 非负整数；非法值回落 fallback（0 是合法值，要保留）。 */
function nonNegativeInt(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.floor(number)
}

/** 数字转文本；缺值写"未知"，避免提示词里出现 NaN。 */
function numberText(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '未知'
  return String(Math.round(number))
}

/** 距今分钟数转文本；缺值写"未知"。 */
function ageText(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return '未知'
  if (number < 1) return '不到 1 分钟'
  return `${Math.round(number)} 分钟`
}

/**
 * 本轮该做什么：不挂载什么都不做；没到阈值什么都不做；越线时按用户开关
 * 在"交给模型"和"整盘落盘"之间二选一。
 *
 * 判定顺序即优先级：未挂载 > 未越线 > AI > 落盘。`pct` 恰等于阈值算"达到"，
 * 因为用户填 90 的意思是"到 90% 就处理"。
 *
 * @param {object} input
 * @param {number} input.pct 已用百分比
 * @param {boolean} input.aiCleanup 用户是否允许调用模型清理
 * @param {number} input.thresholdPct 触发阈值（超出 50–99 会被夹回）
 * @param {boolean} input.mounted 内存盘是否挂载
 * @returns {{ action: 'ai' | 'spill' | 'none', reason: string }} reason 为固定原因码，
 *   'mount-missing' / 'below-threshold' / 'threshold-ai' / 'threshold-spill'
 */
export function decideAction({ pct, aiCleanup, thresholdPct, mounted } = {}) {
  if (!mounted) return { action: ACTION.none, reason: 'mount-missing' }

  const threshold = clampThreshold(thresholdPct)
  const used = Number(pct)
  // pct 读不到（usage 读取失败、字段缺失）时按 0 处理：宁可不动，也不拿脏数据触发破坏性动作。
  const ratio = Number.isFinite(used) ? used : 0
  if (ratio < threshold) return { action: ACTION.none, reason: 'below-threshold' }

  // 只有真正的 true 才调模型；'yes'、1、undefined 之类一律按"不要 AI"落盘。
  if (aiCleanup === true) return { action: ACTION.ai, reason: 'threshold-ai' }
  return { action: ACTION.spill, reason: 'threshold-spill' }
}

/**
 * 拼出交给模型的提示词：把内存盘现状与条目清单摊开，要求它只回一个 JSON 对象。
 *
 * 条目按体积降序、最多列 ENTRY_LIMIT 个（模型看不到的条目也就不可能被它点名）；
 * 清单为空时仍要给出格式说明，让模型回一个空数组而不是自由发挥。
 *
 * @param {object} input
 * @param {object} [input.usage] VolumeUsage；缺失时各数字写"未知"
 * @param {object[]} [input.entries] VolumeEntry[]，顺序不限，这里自己排序
 * @param {number} [input.maxDeletions] 本次最多能删几个；缺省用 AI_MAX_DELETIONS
 * @param {number} [input.thresholdPct] 本次生效的阈值；缺省读 usage.thresholdPct，再缺省用默认值
 * @returns {string} 中文提示词
 */
export function buildPrompt({ usage, entries, maxDeletions, thresholdPct } = {}) {
  const volume = usage !== null && typeof usage === 'object' ? usage : {}
  const limit = nonNegativeInt(maxDeletions, AI_MAX_DELETIONS)
  const threshold = clampThreshold(thresholdPct === undefined ? volume.thresholdPct : thresholdPct)
  const mount = typeof volume.mount === 'string' && volume.mount !== '' ? volume.mount : '(未知挂载点)'

  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.name === 'string' && entry.name !== '')
    .map((entry) => ({
      name: entry.name,
      mb: Number.isFinite(Number(entry.mb)) ? Number(entry.mb) : 0,
      ageMinutes: entry.ageMinutes,
    }))
    .sort((left, right) => right.mb - left.mb)
  const shown = list.slice(0, ENTRY_LIMIT)

  const lines = [
    '你是 DSH（DeepSeek Harness）内存盘临时文件的清理助手。',
    'DSH 把进程的临时写入重定向到一个容量不大的内存盘，盘写满会连带影响整台机器。',
    '现在请判断下面这些一级条目里哪些可以安全删除。',
    '',
    `内存盘：${mount}`,
    `总量：${numberText(volume.totalMb)} MB，已用：${numberText(volume.usedMb)} MB（${numberText(volume.pct)}%），剩余：${numberText(volume.freeMb)} MB`,
    `触发清理的阈值：${threshold}%`,
    '',
  ]

  if (shown.length === 0) {
    lines.push('当前没有可删的一级条目（内存盘是空的，或者没有读到任何条目）。')
    lines.push('这种情况下请直接返回空数组：{"deletions": [], "rationale": "没有可删项"}')
  } else {
    if (list.length > shown.length) {
      lines.push(`共有 ${list.length} 个一级条目，下面只列出体积最大的 ${shown.length} 个：`)
    } else {
      lines.push(`共有 ${shown.length} 个一级条目，按体积从大到小：`)
    }
    shown.forEach((entry, index) => {
      lines.push(`${index + 1}. ${entry.name} —— ${numberText(entry.mb)} MB，最后修改距今 ${ageText(entry.ageMinutes)}`)
    })
  }

  lines.push(
    '',
    '判断规则：',
    '- 这是 DSH 内存盘里的临时文件，删除前先判断它是不是正在被写入：最后修改距今很近（例如 5 分钟内）的条目很可能仍被某个进程持有，删掉会让那个进程报错，不要选它。',
    '- 体积大、久未修改的条目优先；名字里带 out、worker、cache 之类的构建与渲染残留通常是可弃的。',
    `- 本次最多可以要求删除 ${limit} 个条目，超出的部分会被忽略。`,
    '',
    '只输出一个 JSON 对象，形如 {"deletions": ["条目名", ...], "rationale": "一句话"}，不要任何其他文字；只能从给定名字里选；拿不准就不要删。',
  )
  return lines.join('\n')
}

/**
 * 拼出"清理已落盘临时文件"的提示词。
 *
 * 与内存盘那条路的差别在对象与后果：这里的内容已经在磁盘上，删除是永久的，
 * 不会像整盘落盘那样留下第二份副本。所以提示词必须把这一点说清楚，并让模型
 * 只从本轮清单里挑、拿不准就不删。
 *
 * @param {object} input
 * @param {string} [input.spillRoot] 磁盘溢出目录
 * @param {number} [input.totalMb] 溢出目录总体积
 * @param {object[]} [input.entries] VolumeEntry 形状的已落盘条目
 * @param {number} [input.maxDeletions] 本次最多能删几个
 * @returns {string} 中文提示词
 */
export function buildSpillPrompt({ spillRoot, totalMb, entries, maxDeletions } = {}) {
  const limit = nonNegativeInt(maxDeletions, AI_MAX_DELETIONS)
  const root = typeof spillRoot === 'string' && spillRoot !== '' ? spillRoot : '(未知溢出目录)'
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.name === 'string' && entry.name !== '')
    .map((entry) => ({
      name: entry.name,
      mb: Number.isFinite(Number(entry.mb)) ? Number(entry.mb) : 0,
      ageMinutes: entry.ageMinutes,
    }))
    .sort((left, right) => right.mb - left.mb)
  const shown = list.slice(0, ENTRY_LIMIT)

  const lines = [
    '你是 DSH（DeepSeek Harness）临时目录守卫的磁盘清理助手。',
    'DSH 把进程的临时写入导到一个容量不大的内存盘；内存盘越过水位线时，内容会被溢写到磁盘上的溢出目录。',
    '这些条目已经落盘，会持续占用磁盘空间，需要定期清理。删除是永久性的，不会再有第二份副本。',
    '',
    `溢出目录：${root}`,
    `已落盘：${numberText(totalMb)} MB，共 ${list.length} 个条目`,
    '',
  ]

  if (shown.length === 0) {
    lines.push('当前没有可清理的已落盘条目。')
    lines.push('请直接返回空数组：{"deletions": [], "rationale": "没有可清理项"}')
  } else {
    if (list.length > shown.length) {
      lines.push(`共有 ${list.length} 个已落盘条目，下面只列出体积最大的 ${shown.length} 个：`)
    } else {
      lines.push(`共有 ${shown.length} 个已落盘条目，按体积从大到小：`)
    }
    shown.forEach((entry, index) => {
      lines.push(`${index + 1}. ${entry.name} —— ${numberText(entry.mb)} MB，最后修改距今 ${ageText(entry.ageMinutes)}`)
    })
  }

  lines.push(
    '',
    '判断规则：',
    '- 这些是已经落盘的临时产物，删除不可恢复，只选确定不再需要的条目。',
    '- 最后修改距今很近（例如 5 分钟内）的条目可能仍被某个进程使用，删掉会让那个进程报错，不要选它。',
    '- 体积大、久未修改的条目优先；名字里带 out、worker、cache 之类的构建与渲染残留通常是可弃的。',
    `- 本次最多可以要求删除 ${limit} 个条目，超出的部分会被忽略。`,
    '',
    '只输出一个 JSON 对象，形如 {"deletions": ["条目名", ...], "rationale": "一句话"}，不要任何其他文字；只能从给定名字里选；拿不准就不要删。deletions 里写上面列出的完整条目名（含所属时间戳目录，例如 "2026-...-plugin/dsh-site-submit-out-abc"）。',
  )
  return lines.join('\n')
}

/** 形状不对时统一抛这个错，原因码固定为 bad-shape。 */
function badShapeError() {
  return new Error('tmpguard 清理回答无法使用：bad-shape（deletions 必须是字符串数组）')
}

/**
 * 解析模型回答。容忍 ```json 围栏和前后夹带的解释文字（截取第一个 `{` 到最后一个 `}`）。
 *
 * 名字只认 `allowedNames` 里的：模型幻觉出来的名字、顺手写进路径或 `../` 的，
 * 全部丢掉；重复的按第一次出现保留；超过 `maxDeletions` 的直接截断。
 *
 * @param {string} text 模型原始回答
 * @param {object} options
 * @param {Iterable<string>} [options.allowedNames] 允许删除的条目名
 * @param {number} [options.maxDeletions] 一次最多删几个；缺省用 AI_MAX_DELETIONS
 * @returns {{ deletions: string[], rationale: string }} rationale 非字符串时给 ''
 * @throws {Error} message 里带原因码：'no-json'（找不到/解析不了 JSON）、
 *   'bad-shape'（deletions 不是字符串数组）、'empty'（过滤后一个都不剩）
 */
export function parseReply(text, { allowedNames, maxDeletions } = {}) {
  const raw = typeof text === 'string' ? text : ''
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error('tmpguard 清理回答无法解析：no-json（回答里没有 JSON 对象）')
  }

  let parsed
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    throw new Error('tmpguard 清理回答无法解析：no-json（JSON 语法错误）')
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw badShapeError()
  const requested = parsed.deletions
  if (!Array.isArray(requested) || !requested.every((name) => typeof name === 'string')) throw badShapeError()

  const allowed =
    allowedNames instanceof Set
      ? allowedNames
      : new Set(Array.isArray(allowedNames) ? allowedNames : allowedNames ? Array.from(allowedNames) : [])
  const limit = nonNegativeInt(maxDeletions, AI_MAX_DELETIONS)

  const deletions = []
  for (const name of requested) {
    if (deletions.length >= limit) break
    const trimmed = name.trim()
    if (trimmed === '' || !allowed.has(trimmed) || deletions.includes(trimmed)) continue
    deletions.push(trimmed)
  }
  if (deletions.length === 0) {
    throw new Error('tmpguard 清理回答无法使用：empty（过滤后没有剩下可删的条目）')
  }

  return { deletions, rationale: typeof parsed.rationale === 'string' ? parsed.rationale : '' }
}
