/**
 * memdisk.js 的测试：清点、归类、注册表、按容量创建。
 *
 * 所有外部调用都走注入的假 exec 与临时目录：测试不建真卷，也不碰用户主目录下的
 * 注册表与守护 conf。真实链路的验证是 `npm run check` 之外手工跑的只读脚本。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MEMDISK,
  classifyRamDisks,
  collectMemdisks,
  createMemdisk,
  memdiskLimits,
  mergeRegistry,
  normalizeSizeMb,
  parsePlist,
  parseRamDisks,
  parseRegistry,
  parseVolumeSize,
  pickVolumeName,
  readRegistry,
  resolveVolumeNames,
  writeRegistry,
} from '../src/host/memdisk.js'

// ---- 夹具 ----

/**
 * 四种镜像：一个 .dmg（要忽略）、本插件挂载着的卷、别人挂载着的卷、
 * 一块 attach 了但没挂载的 ram。形状取自真机的 `hdiutil info -plist`。
 */
const INFO_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>framework</key>
	<string>710</string>
	<key>images</key>
	<array>
		<dict>
			<key>image-path</key>
			<string>/System/Library/some.dmg</string>
			<key>blockcount</key>
			<integer>35643459</integer>
			<key>blocksize</key>
			<integer>512</integer>
			<key>system-entities</key>
			<array>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk4</string>
				</dict>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk5s1</string>
					<key>mount-point</key>
					<string>/private/var/run/com.apple.cryptexd/x</string>
				</dict>
			</array>
		</dict>
		<dict>
			<key>image-path</key>
			<string>ram://4096000</string>
			<key>blockcount</key>
			<integer>4096000</integer>
			<key>blocksize</key>
			<integer>512</integer>
			<key>writeable</key>
			<true/>
			<key>image-encrypted</key>
			<false/>
			<key>system-entities</key>
			<array>
				<dict>
					<key>content-hint</key>
					<string>GUID_partition_scheme</string>
					<key>dev-entry</key>
					<string>/dev/disk6</string>
				</dict>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk6s1</string>
				</dict>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk7</string>
				</dict>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk7s1</string>
					<key>mount-point</key>
					<string>/Volumes/DSHTmp</string>
				</dict>
			</array>
		</dict>
		<dict>
			<key>image-path</key>
			<string>ram://2097152</string>
			<key>blockcount</key>
			<integer>2097152</integer>
			<key>blocksize</key>
			<integer>512</integer>
			<key>system-entities</key>
			<array>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk8</string>
				</dict>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk8s1</string>
					<key>mount-point</key>
					<string>/Volumes/SomeoneElse</string>
				</dict>
			</array>
		</dict>
		<dict>
			<key>image-path</key>
			<string>ram://131072</string>
			<key>blockcount</key>
			<integer>131072</integer>
			<key>blocksize</key>
			<integer>512</integer>
			<key>system-entities</key>
			<array>
				<dict>
					<key>dev-entry</key>
					<string>/dev/disk9</string>
				</dict>
			</array>
		</dict>
	</array>
	<key>vendor</key>
	<string>Apple</string>
</dict>
</plist>
`

/** 一块 ram 卷的空输出（除了它在建之前：什么都没挂）。 */
const INFO_EMPTY = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>'

/**
 * 造一份只含一个 ram:// 卷的 info 输出。
 * @param {{ mount?: string, device?: string, volumeDevice?: string, sectors?: number }} [options]
 *   `mount` 给空串表示这块卷 attach 了但没挂载。
 */
function infoWith({ mount = '/Volumes/DSHTmp', device = '/dev/disk10', volumeDevice = '/dev/disk11', sectors = 524288 } = {}) {
  const entities = [`<dict><key>dev-entry</key><string>${device}</string></dict>`]
  if (mount !== '') {
    entities.push(`<dict><key>dev-entry</key><string>${volumeDevice}</string><key>mount-point</key><string>${mount}</string></dict>`)
  }
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>images</key><array>`
    + `<dict><key>image-path</key><string>ram://${sectors}</string>`
    + `<key>blockcount</key><integer>${sectors}</integer><key>blocksize</key><integer>512</integer>`
    + `<key>system-entities</key><array>${entities.join('')}</array></dict>`
    + `</array></dict></plist>`
}

/** 假 exec：按 file + 首参分流，记录每一次调用。`infos` 是 info 调用的返回序列，末项重复。 */
function fakeExec(options = {}) {
  const calls = []
  const infos = options.infos ?? (options.info === undefined ? [INFO_FIXTURE] : [options.info])
  let infoIndex = 0
  const exec = async (request) => {
    const { file, args } = request
    calls.push([file, ...args])
    if (options.throwOn === file) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    if (file === 'sysctl') return { code: 0, stdout: options.memsize ?? '17179869184', stderr: '' }
    if (file === 'hdiutil' && args[0] === 'info') {
      const stdout = infos[Math.min(infoIndex, infos.length - 1)]
      infoIndex += 1
      return { code: 0, stdout, stderr: '' }
    }
    if (file === 'hdiutil' && args[0] === 'attach') {
      return {
        code: options.attachCode ?? 0,
        stdout: options.attachOut ?? '/dev/disk10\t\tposix    read/write\t\t',
        stderr: options.attachStderr ?? '',
      }
    }
    if (file === 'hdiutil' && args[0] === 'detach') return { code: options.detachCode ?? 0, stdout: '', stderr: '' }
    if (file === 'diskutil') return { code: options.eraseCode ?? 0, stdout: '', stderr: options.eraseStderr ?? '' }
    throw new Error(`没有预期的调用: ${file} ${args.join(' ')}`)
  }
  exec.calls = calls
  return exec
}

const LIMITS = { minMb: 64, maxMb: 8192, defaultMb: 2000 }
const noSleep = async () => {}

// ---- plist 解析 ----

test('parsePlist：读 dict / array / string / integer / 布尔与自闭合标签', () => {
  const doc = parsePlist(`<plist version="1.0">
<dict>
  <key>flag</key><true/>
  <key>off</key><false/>
  <key>n</key><integer>42</integer>
  <key>empty</key><string/>
  <key>text</key><string>a &amp; b &lt;c&gt;</string>
  <key>list</key><array><string>x</string><string>y</string></array>
  <key>nested</key><dict><key>deep</key><integer>1</integer></dict>
</dict>
</plist>`)
  assert.deepEqual(doc, {
    flag: true,
    off: false,
    n: 42,
    empty: '',
    text: 'a & b <c>',
    list: ['x', 'y'],
    nested: { deep: 1 },
  })
})

test('parsePlist：非 plist 文本与空输入返回 null，不抛', () => {
  assert.equal(parsePlist(''), null)
  assert.equal(parsePlist('framework : 710\nimages : 0'), null)
  assert.equal(parsePlist(null), null)
})

// ---- ram:// 清点 ----

test('parseRamDisks：只留 ram:// 镜像，并算出容量与设备节点', () => {
  const disks = parseRamDisks(INFO_FIXTURE)
  assert.equal(disks.length, 3, '三个 ram:// 镜像，.dmg 那个要忽略')
  assert.deepEqual(disks.map((disk) => disk.imagePath), ['ram://4096000', 'ram://2097152', 'ram://131072'])
  const first = disks[0]
  assert.equal(first.sectors, 4096000)
  assert.equal(first.sizeMb, 2000, '4096000 × 512B = 2000MB')
  assert.equal(first.wholeDevice, '/dev/disk6')
  assert.equal(first.volumeDevice, '/dev/disk6s1')
  assert.equal(first.mountPoint, '/Volumes/DSHTmp')
  assert.equal(first.name, 'DSHTmp')
  assert.equal(first.mounted, true)
  const last = disks[2]
  assert.equal(last.mounted, false, '只有整盘、没有挂载点')
  assert.equal(last.mountPoint, '')
  assert.equal(last.name, '')
  assert.equal(last.volumeDevice, '')
  assert.equal(last.sizeMb, 64)
})

test('parseRamDisks：读不出结构时给空表，不抛', () => {
  assert.deepEqual(parseRamDisks('framework : 710'), [])
  assert.deepEqual(parseRamDisks(null), [])
  assert.deepEqual(parseRamDisks('<plist><dict><key>images</key><array></array></dict></plist>'), [])
})

// ---- 卷名与归类 ----

test('parseVolumeSize：与守护脚本同口径（GB 按 1000MB，小数按精度算）', () => {
  assert.equal(parseVolumeSize('2GB'), 2000)
  assert.equal(parseVolumeSize('"2GB"'), 2000)
  assert.equal(parseVolumeSize('512MB'), 512)
  assert.equal(parseVolumeSize('1024'), 1024)
  assert.equal(parseVolumeSize('1.5GB'), 1500, '1.5 × 1000')
  assert.equal(parseVolumeSize(''), null)
  assert.equal(parseVolumeSize(undefined), null)
  assert.equal(parseVolumeSize('abc'), null)
})

test('resolveVolumeNames：挂载点 basename 与 conf 里的 VOL_NAME 都算本插件的卷', () => {
  const resolved = resolveVolumeNames({ mount: '/Volumes/DSHTmp', confText: 'VOL_NAME="TempRam"\nVOL_SIZE=2GB\n' })
  assert.equal(resolved.base, 'DSHTmp')
  assert.deepEqual(resolved.names, ['dshtmp', 'tempram'])
  assert.deepEqual(resolveVolumeNames({ mount: '' }), { base: '', names: [] })
})

test('classifyRamDisks：按挂载点 / 卷名 / 注册表判定归属，其余归到 unmanaged', () => {
  const disks = parseRamDisks(INFO_FIXTURE)
  const { managed, unmanaged } = classifyRamDisks(disks, {
    mount: '/Volumes/DSHTmp',
    names: ['dshtmp'],
    registry: [{ device: '/dev/disk9', mount: '', sizeMb: 64 }],
  })
  assert.deepEqual(managed.map((disk) => disk.imagePath), ['ram://4096000', 'ram://131072'])
  assert.deepEqual(unmanaged.map((disk) => disk.imagePath), ['ram://2097152'])
  const byMount = managed[0]
  assert.equal(byMount.isConfiguredMount, true)
  assert.equal(byMount.createdByPlugin, false, '守护建的卷不在注册表里')
  assert.equal(byMount.managed, true)
  const byRegistry = managed[1]
  assert.equal(byRegistry.createdByPlugin, true)
  assert.equal(byRegistry.isConfiguredMount, false)
})

test('classifyRamDisks：注册表按整盘、卷设备或挂载点命中都算本插件建的', () => {
  const disks = parseRamDisks(INFO_FIXTURE)
  const whole = classifyRamDisks(disks, { mount: '', names: [], registry: [{ device: '/dev/disk6' }] })
  assert.equal(whole.managed.length, 1)
  const partition = classifyRamDisks(disks, { mount: '', names: [], registry: [{ device: '/dev/disk6s1' }] })
  assert.equal(partition.managed.length, 1)
  const byMount = classifyRamDisks(disks, { mount: '', names: [], registry: [{ mount: '/Volumes/DSHTmp' }] })
  assert.equal(byMount.managed.length, 1)
  assert.equal(byMount.managed[0].createdByPlugin, true)
})

// ---- 注册表 ----

test('parseRegistry / mergeRegistry：坏数据当空表，按设备去重并封顶', () => {
  assert.deepEqual(parseRegistry(''), { version: 1, disks: [] })
  assert.deepEqual(parseRegistry('{ 坏 JSON'), { version: 1, disks: [] })
  assert.deepEqual(parseRegistry(JSON.stringify({ disks: 'nope' })), { version: 1, disks: [] })
  let registry = parseRegistry(JSON.stringify({ version: 1, disks: [{ device: '/dev/disk6', sizeMb: 2000 }] }))
  registry = mergeRegistry(registry, { device: '/dev/disk6', sizeMb: 2000, mount: '/Volumes/DSHTmp' })
  assert.equal(registry.disks.length, 1, '同一设备重复记录要合并')
  assert.equal(registry.disks[0].mount, '/Volumes/DSHTmp')
  registry = mergeRegistry(registry, { device: '/dev/disk7', sizeMb: 512 })
  assert.deepEqual(registry.disks.map((entry) => entry.device), ['/dev/disk6', '/dev/disk7'])
  for (let i = 0; i < MEMDISK.registryCap + 5; i += 1) {
    registry = mergeRegistry(registry, { device: `/dev/disk${100 + i}`, sizeMb: 64 })
  }
  assert.equal(registry.disks.length, MEMDISK.registryCap, `封顶 ${MEMDISK.registryCap} 条`)
})

test('readRegistry / writeRegistry：缺文件给空表，写出去能读回来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-registry-'))
  try {
    const path = join(dir, 'memdisks.json')
    assert.deepEqual(await readRegistry(path), { version: 1, disks: [] })
    const registry = mergeRegistry(await readRegistry(path), {
      device: '/dev/disk6', mount: '/Volumes/DSHTmp', sizeMb: 2000, createdAt: '2026-11-29T00:00:00.000Z',
    })
    assert.equal(await writeRegistry(path, registry), true)
    const back = await readRegistry(path)
    assert.deepEqual(back.disks.map((entry) => entry.device), ['/dev/disk6'])
    // 坏文件也不抛，读成空表
    await writeFile(path, 'not json', 'utf8')
    assert.deepEqual(await readRegistry(path), { version: 1, disks: [] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeRegistry：目录不存在时自建，写不进去时返回 false 而不抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-registry-'))
  try {
    const nested = join(dir, 'deep', 'memdisks.json')
    assert.equal(await writeRegistry(nested, mergeRegistry({ version: 1, disks: [] }, { device: '/dev/disk1', sizeMb: 64 })), true)
    assert.match(await readFile(nested, 'utf8'), /"device": "\/dev\/disk1"/)
    assert.equal(await writeRegistry(dir, { version: 1, disks: [] }), false, '目标是目录时应失败而不是抛')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---- 容量与卷名 ----

test('memdiskLimits：上限取物理内存的一半与硬上限里更小的那个', async () => {
  const sixteen = await memdiskLimits({ exec: fakeExec({}), registry: null })
  assert.equal(sixteen.minMb, MEMDISK.minMb)
  assert.equal(sixteen.maxMb, 8192, '16GB 内存最多 8192MB')
  const big = await memdiskLimits({ exec: fakeExec({ memsize: String(128 * 1024 * 1024 * 1024) }) })
  assert.equal(big.maxMb, MEMDISK.maxMb, '再大也不越过硬上限')
  const small = await memdiskLimits({ exec: fakeExec({ memsize: '2147483648' }) })
  assert.equal(small.maxMb, 1024)
  assert.equal(small.minMb, MEMDISK.minMb, '小内存机器也要留得下最小值')
  const broken = await memdiskLimits({ exec: fakeExec({ throwOn: 'sysctl' }) })
  assert.equal(broken.maxMb, MEMDISK.maxMb, '读不到物理内存时退回硬上限')
})

test('memdiskLimits：defaultMb 用守护 conf 的 VOL_SIZE，越界则夹回来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-conf-'))
  try {
    const conf = join(dir, 'tmpguard.conf')
    await writeFile(conf, 'VOL_NAME=DSHTmp\nVOL_SIZE="4GB"\n', 'utf8')
    assert.equal((await memdiskLimits({ exec: fakeExec({}), confPath: conf })).defaultMb, 4000)
    await writeFile(conf, 'VOL_SIZE="8MB"\n', 'utf8')
    assert.equal((await memdiskLimits({ exec: fakeExec({}), confPath: conf })).defaultMb, MEMDISK.minMb)
    assert.equal((await memdiskLimits({ exec: fakeExec({}), confPath: join(dir, 'missing.conf') })).defaultMb, MEMDISK.defaultMb)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('normalizeSizeMb：只接受区间内的整数 MB，小数四舍五入，越界给出范围', () => {
  assert.deepEqual(normalizeSizeMb('2000', LIMITS), { ok: true, sizeMb: 2000 })
  assert.deepEqual(normalizeSizeMb(512.6, LIMITS), { ok: true, sizeMb: 513 })
  const tooSmall = normalizeSizeMb(8, LIMITS)
  assert.equal(tooSmall.ok, false)
  assert.equal(tooSmall.error, 'size-out-of-range')
  assert.match(tooSmall.detail, /64/)
  assert.match(normalizeSizeMb(99999, LIMITS).detail, /8192/)
  assert.equal(normalizeSizeMb('abc', LIMITS).ok, false)
  assert.equal(normalizeSizeMb(undefined, LIMITS).ok, false)
  assert.equal(normalizeSizeMb(Infinity, LIMITS).ok, false)
})

test('pickVolumeName：与已挂载的卷重名时递增后缀，并挡掉非法名', () => {
  assert.equal(pickVolumeName('DSHTmp', []), 'DSHTmp')
  assert.equal(pickVolumeName('DSHTmp', ['DSHTmp']), 'DSHTmp-2')
  assert.equal(pickVolumeName('DSHTmp', ['DSHTmp', 'DSHTmp-2']), 'DSHTmp-3')
  assert.equal(pickVolumeName('DSHTmp', ['dshtmp']), 'DSHTmp-2', '卷名比较不分大小写')
  assert.equal(pickVolumeName('bad name/../x', []), '')
  assert.equal(pickVolumeName('', []), '')
  assert.equal(pickVolumeName('A'.repeat(40), []), '', '超长卷名拒绝')
})

// ---- 创建 ----

test('createMemdisk：attach → eraseDisk → 重读挂载点 → 记注册表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-memdisk-'))
  try {
    const registryPath = join(dir, 'memdisks.json')
    const exec = fakeExec({ infos: [INFO_EMPTY, infoWith({ mount: '/Volumes/DSHTmp' })] })
    const sleeps = []
    const result = await createMemdisk({
      sizeMb: 256,
      mount: '/Volumes/DSHTmp',
      registryPath,
      exec,
      sleep: async (ms) => { sleeps.push(ms) },
      limits: LIMITS,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.name, 'DSHTmp')
    assert.equal(result.sizeMb, 256)
    assert.equal(result.sectors, 524288, '256MB × 2048 扇区')
    assert.equal(result.device, '/dev/disk10')
    assert.equal(result.mountPoint, '/Volumes/DSHTmp')
    assert.equal(result.mounted, true)
    assert.equal(result.recorded, true)
    assert.deepEqual(
      exec.calls.filter((call) => call[0] === 'hdiutil' && call[1] === 'attach'),
      [['hdiutil', 'attach', '-nomount', 'ram://524288']],
    )
    assert.deepEqual(exec.calls.find((call) => call[0] === 'diskutil'), ['diskutil', 'eraseDisk', 'APFS', 'DSHTmp', '/dev/disk10'])
    const registry = await readRegistry(registryPath)
    assert.deepEqual(registry.disks.map((entry) => entry.device), ['/dev/disk10'])
    assert.equal(registry.disks[0].mount, '/Volumes/DSHTmp')
    assert.equal(registry.disks[0].sizeMb, 256)
    assert.equal(sleeps.length, 0, '第一轮就读到了挂载点，不该等')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createMemdisk：默认卷名与已挂载的卷冲突时递增，自定义名保留', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-memdisk-'))
  try {
    const collision = await createMemdisk({
      sizeMb: 512,
      mount: '/Volumes/DSHTmp',
      registryPath: join(dir, 'a.json'),
      // 第一份 info 里 DSHTmp 已经挂着：再建默认名就要落到 DSHTmp-2
      exec: fakeExec({ infos: [INFO_FIXTURE, infoWith({ mount: '/Volumes/DSHTmp-2' })] }),
      sleep: noSleep,
      limits: LIMITS,
    })
    assert.equal(collision.ok, true, JSON.stringify(collision))
    assert.equal(collision.name, 'DSHTmp-2')
    assert.equal(collision.mountPoint, '/Volumes/DSHTmp-2')
    const custom = await createMemdisk({
      sizeMb: 512,
      name: 'DSHTmpExtra',
      mount: '/Volumes/DSHTmp',
      registryPath: join(dir, 'b.json'),
      exec: fakeExec({ infos: [INFO_EMPTY, infoWith({ mount: '/Volumes/DSHTmpExtra', volumeDevice: '/dev/disk11' })] }),
      sleep: noSleep,
      limits: LIMITS,
    })
    assert.equal(custom.ok, true, JSON.stringify(custom))
    assert.equal(custom.name, 'DSHTmpExtra')
    assert.equal(custom.mountPoint, '/Volumes/DSHTmpExtra')
    assert.deepEqual(['diskutil', ...custom.diskutilArgs], ['diskutil', 'eraseDisk', 'APFS', 'DSHTmpExtra', '/dev/disk10'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createMemdisk：非法卷名直接拒绝，一条命令都不发', async () => {
  const exec = fakeExec({})
  const result = await createMemdisk({
    sizeMb: 256, name: '../escape', mount: '/Volumes/DSHTmp', exec, sleep: noSleep, limits: LIMITS,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'bad-name')
  assert.equal(exec.calls.length, 0)
})

test('createMemdisk：容量越界时一条命令都不发', async () => {
  const exec = fakeExec({})
  const result = await createMemdisk({
    sizeMb: 40000, mount: '/Volumes/DSHTmp', exec, sleep: noSleep, limits: LIMITS,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'size-out-of-range')
  assert.match(result.detail, /8192/)
  assert.equal(exec.calls.length, 0)
})

test('createMemdisk：attach 失败时不碰 diskutil，错误里带上 stderr', async () => {
  const exec = fakeExec({ attachCode: 1, attachOut: '', attachStderr: 'unable to create disk image' })
  const result = await createMemdisk({
    sizeMb: 256, mount: '/Volumes/DSHTmp', exec, sleep: noSleep, limits: LIMITS,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'attach-failed')
  assert.match(result.detail, /unable to create disk image/)
  assert.equal(exec.calls.some((call) => call[0] === 'diskutil'), false)
})

test('createMemdisk：attach 成功但没吐出设备名也按失败处理', async () => {
  const exec = fakeExec({ attachCode: 0, attachOut: 'Unable to open any driver' })
  const result = await createMemdisk({ sizeMb: 256, mount: '/Volumes/DSHTmp', exec, sleep: noSleep, limits: LIMITS })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'attach-failed')
  assert.equal(exec.calls.some((call) => call[0] === 'diskutil'), false)
})

test('createMemdisk：eraseDisk 失败时把刚建的卷 detach 掉，不留孤儿', async () => {
  const exec = fakeExec({ eraseCode: 1 })
  const result = await createMemdisk({ sizeMb: 256, mount: '/Volumes/DSHTmp', exec, sleep: noSleep, limits: LIMITS })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'erase-failed')
  assert.deepEqual(exec.calls.at(-1), ['hdiutil', 'detach', '/dev/disk10'])
})

test('createMemdisk：一直挂不上时报告未挂载，但仍算建出来了', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-memdisk-'))
  try {
    const sleeps = []
    const result = await createMemdisk({
      sizeMb: 256,
      mount: '/Volumes/DSHTmp',
      registryPath: join(dir, 'memdisks.json'),
      exec: fakeExec({ infos: [INFO_EMPTY, infoWith({ mount: '' })] }),
      sleep: async (ms) => { sleeps.push(ms) },
      limits: LIMITS,
    })
    assert.equal(result.ok, true)
    assert.equal(result.mounted, false)
    assert.equal(result.name, 'DSHTmp')
    assert.equal(result.mountPoint, '/Volumes/DSHTmp', '按 diskutil 的自动挂载点兜底')
    assert.ok(sleeps.length >= 1, '重试之间要等')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createMemdisk：注册表写不进去时仍算成功，只报告没记上', async () => {
  const result = await createMemdisk({
    sizeMb: 256,
    mount: '/Volumes/DSHTmp',
    registryPath: '/dev/null/memdisks.json',
    exec: fakeExec({ infos: [INFO_EMPTY, infoWith({ mount: '/Volumes/DSHTmp' })] }),
    sleep: noSleep,
    limits: LIMITS,
  })
  assert.equal(result.ok, true)
  assert.equal(result.recorded, false)
})

// ---- 清点（给状态快照用） ----

test('collectMemdisks：本插件的卷带用量，其余只报数量', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tmpguard-collect-'))
  try {
    const conf = join(dir, 'tmpguard.conf')
    await writeFile(conf, 'VOL_NAME=DSHTmp\nVOL_SIZE="2GB"\n', 'utf8')
    const registryPath = join(dir, 'memdisks.json')
    await writeRegistry(registryPath, mergeRegistry({ version: 1, disks: [] }, { device: '/dev/disk9', sizeMb: 64 }))
    const usageOf = async (mount) => (mount === '/Volumes/DSHTmp'
      ? { mounted: true, mount, totalMb: 2000, usedMb: 100, freeMb: 1900, pct: 5 }
      : { mounted: false, mount, totalMb: 0, usedMb: 0, freeMb: 0, pct: 0 })
    const collected = await collectMemdisks({
      mount: '/Volumes/DSHTmp',
      confPath: conf,
      registryPath,
      exec: fakeExec({}),
      usageOf,
      platform: 'darwin',
    })
    assert.equal(collected.supported, true)
    assert.equal(collected.error, null)
    assert.deepEqual(collected.volumes.map((disk) => disk.imagePath), ['ram://4096000', 'ram://131072'])
    assert.equal(collected.others, 1)
    assert.equal(collected.configuredMount, '/Volumes/DSHTmp')
    assert.equal(collected.configuredMounted, true)
    assert.equal(collected.volumes[0].usedMb, 100)
    assert.equal(collected.volumes[0].pct, 5)
    assert.equal(collected.volumes[1].mounted, false)
    assert.equal(collected.volumes[1].usedMb, 0, '没挂载的卷不量用量')
    assert.deepEqual(collected.limits, { minMb: 64, maxMb: 8192, defaultMb: 2000 })
    assert.equal(collected.registryPath, registryPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('collectMemdisks：一块都没有时给出空表与可用上限，供空态创建', async () => {
  const collected = await collectMemdisks({
    mount: '/Volumes/DSHTmp',
    confPath: '',
    registryPath: '',
    exec: fakeExec({ infos: [INFO_EMPTY] }),
    usageOf: async (mount) => ({ mounted: false, mount, totalMb: 0, usedMb: 0, freeMb: 0, pct: 0 }),
    platform: 'darwin',
  })
  assert.deepEqual(collected.volumes, [])
  assert.equal(collected.others, 0)
  assert.equal(collected.configuredMounted, false)
  assert.equal(collected.limits.defaultMb, MEMDISK.defaultMb)
  assert.equal(collected.error, null)
})

test('collectMemdisks：非 macOS、hdiutil 不在、输出不是 plist 时都安静降级', async () => {
  const offline = await collectMemdisks({ mount: '/Volumes/DSHTmp', exec: fakeExec({}), platform: 'linux' })
  assert.equal(offline.supported, false)
  assert.equal(offline.volumes.length, 0)
  assert.equal(offline.error, 'unsupported-platform')

  const missing = await collectMemdisks({ mount: '/Volumes/DSHTmp', exec: fakeExec({ throwOn: 'hdiutil' }), platform: 'darwin' })
  assert.equal(missing.supported, true)
  assert.equal(missing.volumes.length, 0)
  assert.equal(missing.error, 'hdiutil-unavailable')

  const junk = await collectMemdisks({ mount: '/Volumes/DSHTmp', exec: fakeExec({ info: 'framework : 710' }), platform: 'darwin' })
  assert.equal(junk.error, 'hdiutil-unavailable', '输出不是 plist 也按读不到处理')
})

test('collectMemdisks：默认参数在真机读路径上不抛', async () => {
  const collected = await collectMemdisks({ mount: '/Volumes/DSHTmp' })
  assert.ok(Array.isArray(collected.volumes))
  assert.equal(typeof collected.configuredMount, 'string')
  assert.equal(typeof collected.limits.maxMb, 'number')
  assert.equal(typeof collected.limits.defaultMb, 'number')
})
