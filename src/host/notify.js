/**
 * 系统通知。
 *
 * 只在 macOS 上做实事：用 osascript 走通知中心，用户不用盯着配置页也能知道
 * "内存盘被清过了"。其它平台没有统一的通知入口，直接返回 false——调用方据此
 * 就知道这次没送到，但绝不能因为通知失败影响清理本身。
 *
 * 这一层同样"绝不抛"：osascript 不在、被 TCC 拒了、用户关掉了通知，都是 false。
 */

import { execFile } from 'node:child_process'

const TIMEOUT_MS = 8_000
/** 通知中心自己的截断点比这个早，先截断可以少拼一截没人看的文本。 */
const MAX_TEXT = 400

/**
 * 转义成 AppleScript 字符串字面量里的安全内容：
 * 反斜杠与双引号要转义，换行/制表符换成空格（脚本里不能直接带换行）。
 * @param {unknown} value
 * @returns {string}
 */
function escapeAppleScript(value) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  return text
    .slice(0, MAX_TEXT)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
}

/**
 * 跑一次 osascript；成功即返回。
 * @param {string} script
 * @returns {Promise<void>}
 */
function run(script) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', script], { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

/**
 * 发一条系统通知。
 * @param {{ title?: string, message?: string }} options
 * @returns {Promise<boolean>} 真正送出为 true；非 darwin 或失败为 false
 */
export async function notifyUser({ title, message } = {}) {
  if (process.platform !== 'darwin') return false
  const safeTitle = escapeAppleScript(title) || 'tmpguard'
  const safeMessage = escapeAppleScript(message)
  const script = `display notification "${safeMessage}" with title "${safeTitle}" sound name "Glass"`
  try {
    await run(script)
    return true
  } catch {
    return false
  }
}
