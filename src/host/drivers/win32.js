/**
 * Windows 驱动：用 ImDisk Virtual Disk Driver 的虚拟内存盘（-t vm）。
 *
 * Windows 没有受支持的内置 RAM disk 创建接口（ramdisk.sys 无公开管理 API），
 * 所以必须有第三方内核驱动。选 ImDisk：免费、微软签名、CLI 完备。装了但驱动
 * 没加载时 `imdisk -l` 会把 "driver is not loaded" 写到 stderr 却仍返回 0，
 * 所以探测不能只看退出码，必须读 stderr。
 *
 * 命名约定：ImDisk 的 -t vm 盘没有镜像文件，`imdisk -l` 里也没有卷标行；
 * 识别"本插件建的盘"靠格式化时的卷标 `-p "/fs:ntfs /q /y /v:DSHTmp"`，
 * 再由 PowerShell `Get-Volume` 按 label 读出。没有卷标时用盘符兜底。
 *
 * 创建/删除需要驱动已安装且（多数情况下）提权；未提权时只读的 list/usage
 * 仍可用，探测会返回 needsAdmin，交给上层给明确提示，绝不抛异常。
 */

import { realExec, trimDetail, mbToSectors } from './exec.js'

export const id = 'win32'
export const kind = 'imdisk'

/** 卷标前缀：与 macOS/Linux 的 DSHTmp 一致，重启后靠它找回。 */
export const IMDISK_MARKER = 'DSHTmp'

/** PowerShell：判断当前进程是否在管理员角色里。 */
export const ADMIN_CHECK_COMMAND = Object.freeze({
  file: 'powershell',
  args: ['-NoProfile', '-NonInteractive', '-Command',
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'],
})

/** PowerShell：按盘符读容量与卷标，输出一行 CSV 便于解析。 */
export function volumeInfoCommand(drive) {
  const ps = `Get-Volume -DriveLetter ${drive.replace(':', '')} | ForEach-Object { "$($_.FileSystemLabel),$([math]::Round($_.Size/1MB)),$([math]::Round($_.SizeRemaining/1MB))" }`
  return { file: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', ps] }
}

// ---- 纯解析函数 ----

/**
 * imdisk -l 的输出：按 "Device number N" 切块，抽盘符、容量、卷标。
 * @param {string} text
 */
export function parseImdisks(text) {
  if (typeof text !== 'string' || text === '') return []
  const blocks = text.split(/Device number\s+/i).slice(1)
  const out = []
  for (const block of blocks) {
    const numberMatch = /^(\d+)\b/.exec(block.trimStart())
    const driveMatch = /(?:Drive letter|Mount point):\s*([A-Za-z]:)/i.exec(block)
    if (numberMatch === null || driveMatch === null) continue
    const sizeMatch = /Size:\s*([\d.,]+)\s*([kmgbt]?b?)/i.exec(block)
    const labelMatch = /(?:Volume label|Label):\s*(\S+)/i.exec(block)
    const sizeMb = sizeMatch === null ? 0 : sizeTextToMb(sizeMatch[1], sizeMatch[2])
    const drive = driveMatch[1].toUpperCase()
    out.push({
      device: numberMatch[1],
      drive,
      mountPoint: drive,
      sizeMb,
      name: labelMatch === null ? '' : labelMatch[1],
      volumeLabel: labelMatch === null ? '' : labelMatch[1],
      mounted: true,
    })
  }
  return out
}

/** 把 imdisk 的 "2GB" / "512MB" / 裸字节数换成 MB（按 1024 进制）。 */
function sizeTextToMb(raw, unit) {
  const number = Number.parseFloat(String(raw).replace(/,/g, ''))
  if (!Number.isFinite(number) || number <= 0) return 0
  const u = String(unit ?? '').toLowerCase()
  if (u.startsWith('g')) return Math.round(number * 1024)
  if (u.startsWith('t')) return Math.round(number * 1024 * 1024)
  if (u.startsWith('k')) return Math.max(1, Math.round(number / 1024))
  if (u.startsWith('m') || u === '') return Math.round(number)
  return 0
}

/**
 * 从物理内存字节数或 `TotalPhysicalMemory: <n>` 文本解析出 MB。
 * @param {string | number} raw
 */
export function physicalMemoryMb(raw) {
  const text = typeof raw === 'number' ? String(raw) : String(raw ?? '')
  const match = /(?:TotalPhysicalMemory\s*[:,]?\s*)?(\d{6,})/.exec(text)
  if (match === null) return 0
  const bytes = Number.parseInt(match[1], 10)
  return Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / (1024 * 1024)) : 0
}

/**
 * 盘符归一化：接受 `z`、`Z:`、`z:`，统一成大写带冒号。
 * @param {unknown} raw
 */
export function normalizeDriveLetter(raw) {
  if (typeof raw !== 'string') return ''
  const match = /^([A-Za-z]):?$/.exec(raw.trim())
  return match === null ? '' : match[1].toUpperCase() + ':'
}

// ---- 命令形状 ----

/** ImDisk 的创建/列举/删除命令。size 用 M 后缀（1024 进制），与插件 MB 口径一致。 */
export const imdiskCommands = Object.freeze({
  create({ sizeMb, drive, label = IMDISK_MARKER }) {
    const formatted = normalizeDriveLetter(drive)
    const args = ['-a', '-t', 'vm', '-s', `${Math.round(Number(sizeMb))}M`, '-m', formatted]
    if (label !== '') {
      args.push('-p', `"/fs:ntfs /q /y /v:${label}"`)
    }
    return { file: 'imdisk', args }
  },
  list() {
    return { file: 'imdisk', args: ['-l'] }
  },
  detail({ drive }) {
    return { file: 'imdisk', args: ['-l', '-m', normalizeDriveLetter(drive)] }
  },
  remove({ drive, force = false }) {
    return { file: 'imdisk', args: force ? ['-D', '-m', normalizeDriveLetter(drive)] : ['-d', '-m', normalizeDriveLetter(drive)] }
  },
})

// ---- 驱动对象 ----

/** 探测驱动是否装好、是否提权；只读，不抛。 */
export async function detect({ exec = realExec } = {}) {
  let found = false
  try {
    found = process.platform === 'win32'
  } catch {
    found = false
  }
  // 测试注入的假 exec 不查真机；命令形状本身即可判定可用性。
  const probe = await exec({ file: 'where', args: ['imdisk'] }).catch(() => ({ code: 1, stderr: '' }))
  const installed = probe.code === 0 || /\bimdisk\b/i.test(probe.stdout ?? '')
  let admin = false
  try {
    const check = await exec(ADMIN_CHECK_COMMAND)
    admin = /true/i.test(String(check.stdout ?? '').trim())
  } catch {
    admin = false
  }
  if (!installed && !found) {
    return { ok: false, needsAdmin: false, reason: 'ImDisk is not installed (choco install imdisk-toolkit)' }
  }
  return {
    ok: installed,
    needsAdmin: !admin,
    reason: installed
      ? (admin ? '' : 'ImDisk found, but creating/removing disks requires an elevated session')
      : 'ImDisk driver is not loaded (install imdisk-toolkit and load the driver)',
  }
}

/** 容量上限：硬上限与物理内存一半中较小者。 */
export async function limits({ exec = realExec, hardCapMb = 16 * 1024, minMb = 64, defaultMb = 2000 } = {}) {
  let physical = 0
  try {
    const result = await exec(ADMIN_CHECK_COMMAND.file === 'powershell' ? { file: 'node', args: ['-e', 'process.stdout.write(String(require("os").totalmem()))'] } : { file: 'echo', args: [] })
    physical = physicalMemoryMb(result.stdout)
  } catch {
    physical = 0
  }
  const half = physical > 0 ? Math.floor(physical / 2) : hardCapMb
  const maxMb = Math.max(minMb, Math.min(hardCapMb, half))
  return { minMb, maxMb, defaultMb: Math.min(maxMb, Math.max(minMb, defaultMb)) }
}

/**
 * 清点 ImDisk 虚拟盘：先 imdisk -l 列设备，再按盘符读卷标判断归属。
 * @param {{ exec?: Function, prefix?: string }} [options]
 */
export async function list({ exec = realExec, prefix = IMDISK_MARKER } = {}) {
  let text = ''
  try {
    const result = await exec(imdiskCommands.list())
    // 驱动没加载时 stderr 有话但 exit 仍为 0；这里把它当空表而不是崩。
    if (/not loaded|not installed|no virtual disks/i.test(result.stderr ?? '')) return []
    text = result.stdout ?? ''
  } catch {
    return []
  }
  const disks = parseImdisks(text)
  const wanted = prefix.toLowerCase()

  // imdisk -l 本身不带卷标；用 PowerShell 按盘符补出 FileSystemLabel，
  // 这样格式化时打上 /v:DSHTmp 的盘才能被认出来。PowerShell 不可用时退回到
  // 名字前缀（此时 imdisk 输出里若有 Label 行也能认）。
  const labels = new Map()
  if (disks.length > 0) {
    try {
      const ps = `Get-Volume | ForEach-Object { "$($_.DriveLetter)|$($_.FileSystemLabel)" }`
      const result = await exec({ file: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', ps] })
      if (result.code === 0) {
        for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
          const [letter, label] = line.trim().split('|')
          if (letter && label) labels.set(letter.toUpperCase() + ':', label)
        }
      }
    } catch {
      /* 读不到卷标就退回 imdisk 自己的输出 */
    }
  }

  return disks.map((disk) => {
    const label = labels.get(disk.drive) ?? disk.name
    const named = String(label).toLowerCase().startsWith(wanted)
    return {
      ...disk,
      name: label,
      volumeLabel: label,
      imagePath: disk.mountPoint,
      sectors: mbToSectors(disk.sizeMb),
      wholeDevice: `\\\\.\\ImDisk${disk.device}`,
      volumeDevice: disk.drive,
      matchedByPrefix: named,
      createdByPlugin: named,
      managed: named,
      source: 'imdisk',
      opts: 'virtual-memory',
    }
  })
}

/**
 * 读盘符用量：PowerShell Get-Volume 输出 `label,totalMb,freeMb`。
 * @param {string} drive
 * @param {{ exec?: Function }} [options]
 */
export async function usage(drive, { exec = realExec } = {}) {
  const letter = normalizeDriveLetter(drive)
  const empty = { mounted: false, mount: letter, totalMb: 0, usedMb: 0, freeMb: 0, pct: 0 }
  if (letter === '') return empty
  let stdout = ''
  try {
    const result = await exec(volumeInfoCommand(letter))
    if (result.code !== 0) return empty
    stdout = String(result.stdout ?? '').trim()
  } catch {
    return empty
  }
  const parts = stdout.split(',')
  if (parts.length < 3) return { ...empty, mounted: true }
  const totalMb = Math.max(0, Math.round(Number(parts[1]) || 0))
  const freeMb = Math.max(0, Math.round(Number(parts[2]) || 0))
  const usedMb = Math.max(0, totalMb - freeMb)
  const pct = totalMb > 0 ? Math.min(100, Math.max(0, Math.round((usedMb / totalMb) * 100))) : 0
  return { mounted: true, mount: letter, totalMb, usedMb, freeMb, pct, label: parts[0] }
}

/** 建一块 ImDisk 虚拟内存盘并挂到盘符。 */
export async function create(options = {}) {
  const { exec = realExec } = options
  const sizeMb = Math.round(Number(options.sizeMb))
  if (!Number.isFinite(sizeMb) || sizeMb <= 0) {
    return { ok: false, error: 'bad-size', detail: 'size must be a positive number of MB' }
  }
  const drive = normalizeDriveLetter(options.drive ?? options.mount ?? '')
  if (drive === '') return { ok: false, error: 'bad-drive', detail: 'a drive letter like Z: is required' }
  const label = options.name ?? IMDISK_MARKER
  if (!String(label).toLowerCase().startsWith(IMDISK_MARKER.toLowerCase())) {
    return { ok: false, error: 'bad-name', detail: `volume label must start with ${IMDISK_MARKER}` }
  }
  const probe = await detect({ exec })
  if (!probe.ok) return { ok: false, error: 'imdisk-unavailable', detail: probe.reason }
  if (probe.needsAdmin) {
    return { ok: false, error: 'needs-admin', detail: 'creating an ImDisk RAM disk requires an elevated session' }
  }
  const cmd = imdiskCommands.create({ sizeMb, drive, label })
  const result = await exec(cmd).catch((error) => ({ code: 1, stdout: '', stderr: String(error?.message ?? error) }))
  if (result.code !== 0) {
    return { ok: false, error: 'create-failed', detail: trimDetail(result.stderr || `imdisk create failed`) }
  }
  return {
    ok: true,
    name: label,
    mountPoint: drive,
    drive,
    device: `\\\\.\\ImDisk`,
    sizeMb,
    sectors: mbToSectors(sizeMb),
    mounted: true,
    recorded: false,
    error: null,
    detail: '',
    cmd: [cmd.file, ...cmd.args],
  }
}

/** 删除一块 ImDisk 盘。 */
export async function remove({ drive, exec = realExec, force = false } = {}) {
  const cmd = imdiskCommands.remove({ drive, force })
  const result = await exec(cmd).catch((error) => ({ code: 1, stderr: String(error?.message ?? error) }))
  return { ok: result.code === 0, error: result.code === 0 ? null : 'remove-failed', detail: result.code === 0 ? '' : trimDetail(result.stderr) }
}

export const driver = { id, kind, detect, limits, list, usage, create, remove }
export default driver
