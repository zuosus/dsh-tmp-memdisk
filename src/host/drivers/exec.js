/**
 * 各平台驱动共用的命令执行器：把 execFile 的错误/超时统一成结果对象。
 *
 * 驱动只关心"命令返回了什么"，不关心 Node 回调里 error 的形状；测试注入
 * 同一个形状的假 exec，三套驱动的测试就不用各自模拟 error 对象。
 */
import { execFile } from 'node:child_process'

/** 默认超时；mount/imdisk 这类命令几秒内该结束，卡住就不等。 */
export const CMD_TIMEOUT_MS = 30_000
export const MAX_BUFFER = 8 * 1024 * 1024

/** 默认执行器：execFile → { code, stdout, stderr }。 */
export const realExec = (request) => new Promise((resolve) => {
  execFile(
    request.file,
    request.args ?? [],
    { timeout: request.timeout ?? CMD_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
    (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : (error ? String(error.message ?? error) : ''),
      })
    },
  )
})

/** 把任意文本压成一行短摘要，用于错误 detail，避免把整段 help 塞进状态接口。 */
export function trimDetail(text, max = 300) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** MB → 512 字节扇区数（与 macOS 驱动字段兼容）。 */
export function mbToSectors(sizeMb) {
  return Math.round(Number(sizeMb) * 2048)
}

/** 把挂载路径的 basename 取出来（兼容 Windows 反斜杠）。 */
export function basenameOf(path) {
  const cut = Math.max(String(path).lastIndexOf('/'), String(path).lastIndexOf('\\'))
  return cut >= 0 ? String(path).slice(cut + 1) : String(path)
}
