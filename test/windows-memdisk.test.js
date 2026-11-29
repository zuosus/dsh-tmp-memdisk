/**
 * Windows ImDisk 驱动：命令形状与解析器，全靠可注入的 exec，不碰真实系统。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  imdiskCommands,
  parseImdisks,
  physicalMemoryMb as windowsMemoryMb,
  normalizeDriveLetter,
  IMDISK_MARKER,
} from '../src/host/drivers/win32.js'

/** imdisk -l 的一段真实风格输出。 */
const IMDISK_LIST = [
  'ImDisk Virtual Disk Driver',
  '',
  'Device number 0',
  'Drive letter: Z:',
  'Image file: (none)',
  'Size: 2GB',
  'Device type: Virtual disk',
  '',
  'Device number 1',
  'Drive letter: Y:',
  'Size: 512MB',
].join('\r\n')

test('imdiskCommands.create：用 vm 类型建盘并挂到盘符，打上标记', () => {
  const cmd = imdiskCommands.create({ sizeMb: 2048, drive: 'Z:', label: 'DSHTmp' })
  assert.equal(cmd.file, 'imdisk')
  assert.ok(cmd.args.includes('-a'))
  assert.ok(cmd.args.includes('-t'))
  assert.ok(cmd.args.includes('vm'))
  assert.ok(cmd.args.some((arg) => /2048(M|MB)/i.test(arg)))
  assert.ok(cmd.args.includes('-m'))
  assert.ok(cmd.args.includes('Z:'))
})

test('imdiskCommands.list / remove：形状固定', () => {
  assert.deepEqual(imdiskCommands.list(), { file: 'imdisk', args: ['-l'] })
  assert.deepEqual(imdiskCommands.remove({ drive: 'Z:' }), { file: 'imdisk', args: ['-d', '-m', 'Z:'] })
})

test('parseImdisks：从 imdisk -l 抽出盘符、容量、设备号', () => {
  const disks = parseImdisks(IMDISK_LIST)
  assert.equal(disks.length, 2)
  const first = disks[0]
  assert.equal(first.drive, 'Z:')
  assert.equal(first.device, '0')
  assert.equal(first.sizeMb, 2048)
  assert.equal(first.name, '', 'imdisk -l 本身不输出卷标，name 需由 Get-Volume 补')
  assert.equal(first.mountPoint, 'Z:')
  assert.equal(first.mounted, true)
  const second = disks[1]
  assert.equal(second.sizeMb, 512)
})

test('parseImdisks：输出里有 Volume label 行时抽出卷标', () => {
  const disks = parseImdisks('Device number 4\r\nDrive letter: W:\r\nVolume label: DSHTmp-2\r\nSize: 1GB\r\n')
  assert.equal(disks.length, 1)
  assert.equal(disks[0].name, 'DSHTmp-2')
  assert.equal(disks[0].sizeMb, 1024)
})

test('parseImdisks：没有盘符的行跳过，不猜设备', () => {
  const disks = parseImdisks('Device number 3\nSize: 1GB\n')
  assert.equal(disks.length, 0)
})

test('parseImdisks：坏输入给空表，不抛', () => {
  assert.deepEqual(parseImdisks(''), [])
  assert.deepEqual(parseImdisks(null), [])
})

test('normalizeDriveLetter：接受 X: 与 X，补上冒号并大写', () => {
  assert.equal(normalizeDriveLetter('z'), 'Z:')
  assert.equal(normalizeDriveLetter('Z:'), 'Z:')
  assert.equal(normalizeDriveLetter('z:'), 'Z:')
  assert.equal(normalizeDriveLetter(''), '')
  assert.equal(normalizeDriveLetter('ZZ:'), '')
  assert.equal(normalizeDriveLetter('1:'), '')
})

test('windowsMemoryMb：从 TotalPhysicalMemory 或总内存字节解析', () => {
  assert.equal(windowsMemoryMb('17179869184'), 16384, '裸字节数按 MB 换算')
  assert.equal(windowsMemoryMb('TotalPhysicalMemory: 17179869184'), 16384)
  assert.equal(windowsMemoryMb('bad'), 0)
})

test('IMDISK_MARKER：标记稳定，可用于区分本插件建的盘', () => {
  assert.equal(IMDISK_MARKER, 'DSHTmp')
})
