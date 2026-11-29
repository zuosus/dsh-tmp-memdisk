# 临时目录守卫

接管 DSH 对系统临时目录（macOS 上位于 `/private/var/folders/.../T`）的写入，
避免构建和测试产物在那里无限累积。

## 它做三件事

**一、重定向。** 插件激活后把 DSH 进程的 `TMPDIR` / `TMP` / `TEMP` 指向内存盘
（默认 `/Volumes/DSHTmp`）。之后 DSH 自己以及它派生的子进程调用 `os.tmpdir()`
时都落在内存盘上。内存盘由 tmpguard 守护管理：越过水位线告警、空闲时把内容
溢写到磁盘、写 JSON 报告。

**二、收割。** 仍然出现在原临时目录里的 `dsh-*` 目录，超过 `reapAgeMinutes`
就被搬到磁盘溢出目录，并写一份报告。这一条覆盖那些不认 `TMPDIR` 的写入。

**三、水位监管。** 每 `intervalSeconds` 秒量一次内存盘的已用百分比。越过阈值
（默认 90%）时按配置二选一：交给 AI 分析清理，或整盘落盘到磁盘。默认是后者——
不调模型，只把内存盘上的内容整体溢写到磁盘溢出目录。

内存盘写满会让构建直接失败（`ram://` 是固定容量块设备，不会溢出到 swap），
所以监管是必需的而不是可选的：必须有人在它到 100% 之前排水。

**四、容量突增提醒（默认关闭）。** 打开 `injectOnSurge` 后，每次检查比较内存盘
用量相对上一次的增量；增加超过 `surgeDeltaMb`（默认 256 MB）且距离上次提醒超过
`surgeCooldownMinutes`（默认 10 分钟）时，向当前活跃的 DSH 会话注入一条提示，
请模型在完成手头任务后清理测试/构建留下的临时文件。这条提示只进入那次会话的下
一步上下文，不会唤醒或打断正在运行的工作，也不会写进 system prompt。

需要说明的是：插件无法判断是哪一次工具调用造成了写入（DSH 的 initiator 信息不跨
定时器），所以提示会发给所有活跃会话，可能包含与这次激增无关的会话。首次启用后
的第一次采样只建立基线，不会误报；重启后同理。

## 清理策略

水位监管的默认行为是**只落盘，不调模型**：`aiCleanup` 默认 `false`。

**关闭时（默认）**：已用百分比达到 `aiCleanupThresholdPct` 就把内存盘上的一级
条目整体 `mv` 到磁盘溢出目录（`<spillRoot>/<时间戳>-<原因>/`），系统元数据目录
与插件状态目录跳过。整个过程不调用任何模型，不产生模型费用。

**打开时**：把用量与一级条目清单交给所选模型，要求它只输出一个 JSON 对象：

```json
{"deletions": ["名字"], "rationale": "一句话"}
```

插件按白名单校验这个回答，再删除对应的条目。整个过程有 90 秒总超时。

打开 AI 清理但没有可用模型、或模型调用失败（超时、回答解析不出 JSON、点名了
清单上没有的东西）时，插件退回落盘：把整盘搬到磁盘溢出目录，而不是把内存盘
留给 ENOSPC。落盘是无损的兜底，AI 只是比它更省事的选项。

**阈值**：`aiCleanupThresholdPct`，百分比，范围 50–99，默认 90。用的是「内存盘
已用百分比」而不是绝对 MB——百分比与守护脚本的水位口径一致，换一块更大或更小的
内存盘时不用重新调参。

**模型**：`aiCleanupModel`，写成 `provider/model`。留空表示跟随用户在 DSH 里
当前选择的模型。模型 id 本身可以带斜杠（`Qwen/Qwen3.8-Flash-Next`），所以只在
第一个 `/` 处切分。

## 通知

`notifyOnCleanup` 默认打开。每次清理之后发一条系统通知：AI 删除时给出前后水位、
删除项数与腾出的空间，整盘落盘时给出水位与溢写量；清理彻底失败时也会发一条，
标题里标明是失败。macOS 上走 `osascript`。

通知不是关键路径：发送失败（非 macOS、没有通知权限、`osascript` 出错）只是这一
条通知没出现，清理本身照常完成，也不会因此被记成失败。

## 手动清理已落盘文件

自动清理只管内存盘；已经溢写到磁盘的临时文件仍然占着磁盘。运行状态区因此提供
「用模型清理已落盘文件」按钮（`POST /dsh-tmp-memdisk/spill/ai-clean`）：

1. 枚举 `spillRoot/<时间戳>-<原因>/<条目>`，按修改时间从旧到新取前 40 个；
2. 把「桶/条目」相对名、体积与年龄交给 `aiCleanupModel`（留空跟随当前选择）；
3. 只删除回答里点名、且仍在白名单里的条目；带 `..`、绝对路径、单段名、点开头
   或受保护的名字一律拒绝；删空的桶用 `rmdir` 收回。

删除是永久的，落盘副本就是最后一份；因此没有可用模型时一个都不删。手动清理
不要求打开 `aiCleanup`，也不改变水位策略。成功写 `cleanup-spill-ai` 报告，
模型失败写 `cleanup-spill-ai-failed`；`notifyOnCleanup` 打开时同样发通知。

## 能力边界

插件无法在文件系统层拦截任意写入——内核不提供用户态的文件系统钩子，
Cordis 插件也改不了 syscall。所以策略是：**能导流的导流，导不走的全量收割**。

具体来说：

- 认 `TMPDIR` 的进程（Node、大多数 CLI、`mktemp`）会被完整导到内存盘。
- 不认 `TMPDIR`、或自己算临时路径的进程，写入仍会落到 `/private/var`，
  由收割在时限内清理。
- 插件卸载或 DSH 退出时会还原环境变量；未排水的内存盘内容会随进程消失。
- **AI 只删内存盘根下的一级条目。** 点开头的条目一律跳过（`.DS_Store`、
  `.fseventsd`、`.Spotlight-V100`，以及 TmpDisk 自己写在卷上的 `.tmpdisk`），
  与守护脚本 `do_drain()` 的口径一致；即使模型点名要删也会被跳过。落盘也一样
  跳过这些名字，所以溢写目录里不会出现系统元数据。
- **模型的回答要过校验。** 必须能解析出一个带 `deletions` 的 JSON 对象；名字必须
  真实存在于交给它的清单里，否则本轮按解析失败处理、一个都不删。一次最多删 200
  项，交给模型的清单本身也封顶 40 项，避免一个失控的回答把整盘清空。
- **内存盘写满仍然会让构建失败。** 监管窗口只有 `intervalSeconds` 那么宽，一次
  大的突发写入可以在这之前把它填满。
- **落盘不是零成本。** 从内存搬到磁盘要占磁盘空间、也要花时间；溢出目录需要定期
  清理，否则磁盘只是换了个地方涨。

## 配置

在 `cordis.patch.yml` 里插件行的 `config` 下改，也可以在插件配置页里直接改下面标
「实时生效」的四个字段。

| 键 | 默认 | 实时生效 | 说明 |
|---|---|---|---|
| `mount` | `/Volumes/DSHTmp` | 否 | 内存盘挂载点 |
| `redirectProcessTmp` | `true` | 否 | 是否重定向进程临时目录 |
| `reapAgeMinutes` | `10` | 否 | 残留目录超过多少分钟算超龄 |
| `intervalSeconds` | `60` | 否 | 水位检查周期（秒） |
| `reapPrefix` | `dsh-` | 否 | 原临时目录里要收割的目录名前缀 |
| `guardScript` | `$DSH_HOME/plugins/dsh-tmp-memdisk/daemon/tmpguard.sh` | 否 | 守护脚本路径 |
| `spillRoot` | `$DSH_HOME/plugins/dsh-tmp-memdisk/spill` | 否 | 溢写落盘位置 |
| `reportDir` | `$DSH_HOME/plugins/dsh-tmp-memdisk/logs` | 否 | 报告位置 |
| `aiCleanup` | `false` | **是** | 越线时是否交给 AI 清理；关闭则整盘落盘 |
| `aiCleanupThresholdPct` | `90` | **是** | 内存盘已用百分比达到多少时触发清理（50–99） |
| `aiCleanupModel` | `''` | **是** | `provider/model`；留空 = 跟随用户当前选择的模型 |
| `notifyOnCleanup` | `true` | **是** | 清理后是否发系统通知 |

标「实时生效」的四个字段由 Loader 以引用方式交给插件，每轮评估现读：改完下一轮就
用新值，不重载插件、不打断正在跑的构建。其余字段参与重定向与定时器的构造，改完要
重载插件才彻底生效。

配置页读 `GET /dsh-tmp-memdisk/state` 拿当前状态，`POST /dsh-tmp-memdisk/run` 可以立即
跑一轮评估，`POST /dsh-tmp-memdisk/spill/clear` 清空磁盘溢出目录，
`POST /dsh-tmp-memdisk/spill/ai-clean` 手动用模型清理已落盘文件。

## 内存盘清点与管理

插件按**运行环境自动选择**内存盘工具，探测集中在一个地方
（`src/host/platform.js`）：优先看 `process.platform`，再查所需命令是否可用；
用户无需手动配置驱动类型。

| 平台 | 工具 | 建盘命令 | 清点来源 | 归属线索 | 权限 |
| --- | --- | --- | --- | --- | --- |
| macOS (`darwin`) | hdiutil + diskutil | `hdiutil attach -nomount ram://N` + `diskutil eraseDisk APFS` | `hdiutil info -plist` | 挂载点 / 卷名前缀 / 注册表 | 普通用户 |
| Linux (`linux`) | tmpfs | `mount -t tmpfs -o size=Nm,mode=1777 tmpfs <dir>` | `/proc/mounts`（`size=` 在选项里） | 挂载目录 basename 前缀 `DSHTmp` | 需要 root / CAP_SYS_ADMIN |
| Windows (`win32`) | ImDisk 虚拟盘 | `imdisk -a -t vm -s NM -m X: -p "/fs:ntfs /q /y /v:DSHTmp"` | `imdisk -l` + `Get-Volume` 卷标 | 卷标前缀 `DSHTmp` | 需要安装驱动 + 提权 |

工具缺失或平台不支持时，这一段安静降级成配置页的一行说明，不抛异常、不阻塞其余
配置；`memdisks.error` 带上原因（如 `missing required tool(s): hdiutil, diskutil`
或 `ImDisk ... not found`）。Linux 未提权时清点/用量仍可读，创建返回 `needs-root`；
Windows 未装 ImDisk 时返回 `imdisk-unavailable`，并提示安装命令
（`choco install imdisk-toolkit`）。插件**不会**自行安装内核驱动。

配置页的状态区会列出**本插件创建或管理的 memdisk**。清点每 15 秒随状态一起刷新，
macOS 上用三条线索判定归属（命中任一即算"管理的"）：

- 挂载点等于配置的 `mount`（默认 `/Volumes/DSHTmp`）——守护脚本建的卷也算；
- 卷名等于配置挂载点的 basename，或守护 `tmpguard.conf` 里的 `VOL_NAME`；
- 设备在插件注册表 `$DSH_HOME/plugins/dsh-tmp-memdisk/memdisks.json` 里——
  插件通过配置页亲手 attach 过的卷。

不属于本插件的 RAM disk 只在列表下方报一个数量，不展示细节也不操作它们。每一块
受管卷显示容量、挂载点与已用百分比（没挂载的显示"未挂载"）。

### 名字约定：一律以 `DSHTmp` 开头

本插件创建的卷名**必须**以 `DSHTmp` 开头（`DSHTmp`、`DSHTmp-2`、`DSHTmpBig` 都合规）。
这不是命名风格，而是**重启后的发现机制**：DSH 重启后注册表可能丢了、配置的挂载点可能
因为卷被卸载而失效，但只要扫一遍 `hdiutil info`，凡是卷名以 `DSHTmp` 开头的
`ram://` 卷就是本插件建过的，可以直接挂接过去，而不是再建一块把内存翻倍占用。

不合规的名字（例如 `TmpExtra`）在创建时直接拒绝，错误文案写明前缀要求；插件不会悄悄
加前缀去改调用方的意图。

激活时的挂载点解析顺序（`resolveStartupMount`，同步执行，赶在重定向 `TMPDIR` 之前）：

1. 配置的 `mount` 是一个已挂载的目录 → 用它；
2. 否则扫 `hdiutil info`，找卷名以 `DSHTmp` 开头且已挂载的卷 —— 优先配置的挂载点，
   其次正好叫 `DSHTmp`，再次按名字排序取第一个 —— 把它的挂载点接过来；
3. 都没有 → 用配置值，交给守护脚本去建。

接回成功时写一份 `memdisk-adopted` 报告，并把 `TMPDIR` 指向接回的那块卷；此后
`cfg.mount` 一律等于实际在用的挂载点，水位监管与清理都盯着同一块盘。

### 守护脚本的卷名也纳入同一约定

守护（`tmpguard.sh`）建的卷同样必须带前缀，否则"按名字找回"就漏掉一类卷。
插件在同步阈值的同时会检查 `tmpguard.conf` 的 `VOL_NAME`：

- 已带前缀（`DSHTmp`、`DSHTmpBig`）→ 一个字都不动；
- 不带前缀 → 改写成 `DSHTmp`；若 `MNT` 正好是 `/Volumes/<老名字>`（也就是
  `diskutil` 的自动挂载点），一并改到 `/Volumes/DSHTmp` 保持一致；自定义的
  `MNT` 路径不碰；
- **老卷还挂着时拒绝改名**，只写一份 `guard-conf-warning` 报告。因为改名会让守护
  按新名字再建一块，而老卷还占着内存——那正是这套约定要避免的事。等老卷卸载后
  下一次同步自然完成改名。

改写仍然只动插件接管的那几行，注释与对齐原样保留，第一次改动前留
`tmpguard.conf.bak-first-sync`。

**没有受管卷时**，配置页给出容量输入框（默认取守护 `VOL_SIZE`，上限是物理内存的
一半与 16 GB 里更小者，下限 64 MB）和"创建内存盘"按钮。点击后走与守护脚本相同的
两步：`hdiutil attach -nomount ram://<sectors>`，然后
`diskutil eraseDisk APFS <卷名> <设备>`；成功后把设备记进注册表，下次清点就能认出
它是插件建的。任一步失败都会 detach 刚建出来的空卷，不留占内存的孤儿。创建口是
`POST /dsh-tmp-memdisk/memdisk/create`，请求体 `{"sizeMb": 1024}`，可选 `name`。

上面这条创建口在三个平台都可用：macOS 走 hdiutil 两步建盘，Linux 建一块 tmpfs
挂载到 `mount`（路径须以 `DSHTmp` 开头，未提权返回 `needs-root`），Windows 建一块
ImDisk 虚拟盘挂到盘符（卷标以 `DSHTmp` 开头，未装驱动或未提权返回明确错误）。
工具不可用时安静降级成一行说明，不报错也不阻塞其余配置。

## 报告

`$DSH_HOME/plugins/dsh-tmp-memdisk/logs/plugin-<时间>-<事件>.json`，事件包括
`redirect-applied`、`reaped`、`mount-missing`、`plugin-unloaded`。

水位监管与 AI 清理另记一份报告，事件名以 `cleanup-` 开头，与上面这几个迁移事件
分开，这样「搬了什么」和「为什么搬 / 为什么删」可以分开查：`cleanup-ai`（模型
清理本轮）、`cleanup-spill`（整盘落盘，包括 AI 失败后退回的那次）、
`cleanup-ai-failed`（模型调用失败）、`cleanup-spill-ai`（手动清理已落盘文件）、
`cleanup-spill-ai-failed`（手动清理失败）、`cleanup-skipped`（内存盘不可用）、
`cleanup-failed`（本轮整体失败）；清空溢出目录记 `spill-cleared`。

守护脚本自己也会往同一目录写 `report-<时间>.json`，记录水位、排水与恢复。

## 前置条件

需要 macOS 系统自带的 `hdiutil`/`diskutil`（建内存盘，无第三方依赖）
和本机的 `tmpguard.sh` 守护脚本。内存盘不存在时插件会尝试让守护重建；
重建失败则跳过重定向，只做收割。

AI 清理（`aiCleanup: true`）另外需要 DSH 里至少有一个可用的已注册模型；
`aiCleanupModel` 留空时用的是用户此刻正在用的那个。一个都用不上时那一轮退回落盘。
