/**
 * Linux tmpfs 驱动：创建、清点、容量换算、删除都靠可注入的 exec，
 * 不真的 mount。命令形状与输出解析在这里定死，真机验证另行手工做。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parseProcMounts,
  tmpfsCommands,
  parseTmpfsMounts,
  physicalMemoryMb,
  normalizeMountPath,
} from '../src/host/drivers/linux.js'

/** 模拟 /proc/mounts 的一段：rootfs / tmpfs /dev/shm 与我们要管理的 tmpfs。 */
const PROC_MOUNTS = [
  'overlay / overlay rw,relatime 0 0',
  'tmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0',
  'tmpfs /Volumes/DSHTmp tmpfs rw,nosuid,nodev,size=524288k 0 0',
  'tmpfs /Volumes/DSHTmp-2 tmpfs rw,size=256m 0 0',
  'none /somewhere tmpfs rw,size=1g 0 0',
].join('\n') + '\n'

test('parseProcMounts：逐行拆成 device/mount/fstype/opts，忽略空行', () => {
  const rows = parseProcMounts('tmpfs /dev/shm tmpfs rw,nosuid 0 0\n\n')
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0], {
    device: 'tmpfs',
    mount: '/dev/shm',
    fstype: 'tmpfs',
    opts: 'rw,nosuid',
  })
})

test('parseProcMounts：转义空格照原样保留，不按空格再切路径', () => {
  const rows = parseProcMounts('tmpfs /Volumes/My\\040Disk tmpfs rw 0 0')
  assert.equal(rows[0].mount, '/Volumes/My\\040Disk')
})

test('parseTmpfsMounts：只留 tmpfs，并把 size= 换算成 MB', () => {
  const mounts = parseTmpfsMounts(PROC_MOUNTS, { prefix: 'DSHTmp' })
  assert.equal(mounts.length, 4, '/dev/shm /Volumes/DSHTmp /Volumes/DSHTmp-2 /somewhere 都是 tmpfs')
  const first = mounts.find((m) => m.mountPoint === '/Volumes/DSHTmp')
  assert.equal(first.name, 'DSHTmp')
  assert.equal(first.sizeMb, 512, 'size=524288k → 512MB')
  assert.equal(first.managed, true)
  assert.equal(first.mounted, true)
  const second = mounts.find((m) => m.mountPoint === '/Volumes/DSHTmp-2')
  assert.equal(second.sizeMb, 256, 'size=256m → 256MB')
  const shm = mounts.find((m) => m.mountPoint === '/dev/shm')
  assert.equal(shm.managed, false, '没有 DSHTmp 前缀的不算本插件的')
  assert.equal(shm.sizeMb, 0, '没写 size= 的不知道容量')
})

test('parseTmpfsMounts：size=g / size 单位大小写都认，坏值当 0', () => {
  const mounts = parseTmpfsMounts('tmpfs /x tmpfs rw,size=1g 0 0\ntmpfs /y tmpfs rw,size=abc 0 0')
  assert.equal(mounts.find((m) => m.mountPoint === '/x').sizeMb, 1024)
  assert.equal(mounts.find((m) => m.mountPoint === '/y').sizeMb, 0)
})

test('parseTmpfsMounts：k 按 1024 换算，裸数字按字节', () => {
  const mounts = parseTmpfsMounts('tmpfs /x tmpfs rw,size=2048k 0 0\ntmpfs /y tmpfs rw,size=1048576 0 0')
  assert.equal(mounts.find((m) => m.mountPoint === '/x').sizeMb, 2)
  assert.equal(mounts.find((m) => m.mountPoint === '/y').sizeMb, 1)
})

test('tmpfsCommands：create 命令带 size 且 mount 到目标目录', () => {
  const cmd = tmpfsCommands.create({ sizeMb: 512, mount: '/Volumes/DSHTmp', label: 'DSHTmp' })
  assert.equal(cmd.file, 'mount')
  assert.ok(cmd.args.includes('-t'))
  assert.ok(cmd.args.includes('tmpfs'))
  assert.ok(cmd.args.some((arg) => arg === 'size=512m' || arg.startsWith('size=')))
  assert.ok(cmd.args.includes('/Volumes/DSHTmp'))
})

test('tmpfsCommands：remove 用 umount，list 优先 findmnt、可退化到 cat /proc/mounts', () => {
  assert.equal(tmpfsCommands.remove({ mount: '/Volumes/DSHTmp' }).file, 'umount')
  const list = tmpfsCommands.list()
  assert.equal(list.file, 'findmnt')
  assert.ok(list.args.includes('-t'))
  const fallback = tmpfsCommands.list({ useFindmnt: false })
  assert.equal(fallback.file, 'cat')
  assert.ok(fallback.args.includes('/proc/mounts'))
})

test('physicalMemoryMb：从 MemTotal 行解析出 MB，容错不抛', () => {
  assert.equal(physicalMemoryMb('MemTotal:       16384000 kB\nMemFree: 123 kB\n'), 16000)
  assert.equal(physicalMemoryMb('broken'), 0)
  assert.equal(physicalMemoryMb(''), 0)
})

test('normalizeMountPath：必须是绝对路径，去掉末尾斜杠', () => {
  assert.equal(normalizeMountPath('/Volumes/DSHTmp/'), '/Volumes/DSHTmp')
  assert.equal(normalizeMountPath('/Volumes/DSHTmp'), '/Volumes/DSHTmp')
  assert.equal(normalizeMountPath('relative/path'), '')
  assert.equal(normalizeMountPath(''), '')
  assert.equal(normalizeMountPath('/'), '/')
})
