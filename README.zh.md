# 临时目录守卫

接管 DeepSeek Harness（DSH）的临时写入，让它们落到受监管的内存盘上，
而不是堆在 `/private/var` 里。

它不试图封堵写入。内核与 Cordis 都没有给用户态提供文件系统钩子，
所以策略是**能导流的导流，导不走的全量收割**。

---

## 实际遇到的问题

2026-11-29，macOS 的用户临时目录
`/private/var/folders/r2/tyrkg2w94y7bpc47t_m_fy380000gn/` 涨到了 **56 GB**。
数据卷占用 **92 %**（228 GB 里用了 186 GB，只剩 17 GB），机器已经快不可用了。

这 56 GB 的构成：

| 位置 | 体积 | 数量 |
|---|---|---|
| `T/dsh-site-submit-out-*` | 约 19.5 GB | 1,563 |
| `T/dsh-site-submit-worker-*` | 约 8.5 GB | 1,562 |
| `T/dsh-iconurl-out-*` | 约 3.8 GB | 305 |
| 其他 `T/dsh-*` 临时目录 | 约 23 GB | 约 3,900 |
| **全部 `dsh-*` 临时目录** | **约 55 GB（98 %）** | **7,374** |
| DSH 自己的 `dsh-workspace-changes-*` | 5 MB | 7 |
| `C/`（clang 与系统缓存） | 1.1 GB | — |

也就是说，这个目录几乎**全部**是某一个项目测试套件的残留，不是 DSH 本身产生的。

### 根因

`~/Code/dsh-site` 渲染静态页并把 Worker 打成自包含的包，它的测试会真的执行
构建和打包：

```js
const out = mkdtempSync(join(tmpdir(), "dsh-site-submit-out-"));
```

**40 个测试文件**调用了 `mkdtempSync`，**零个**注册清理钩子 —— 整个套件里没有
`t.after`、没有 `after`、没有 `rmSync`。于是每一遍 `node --test test/` 都会把
构建产物永久留在临时目录里：

```
766 tests   14.8 s   1.1 GB   121 个目录   ← 一遍
55 GB ÷ 1.1 GB ≈ 50 遍
```

macOS 只在重启或目录三天未被访问时才清理用户临时目录，
所以反复跑测试的产生速度远快于系统回收速度。

### 我们实测到的内存盘上限

把这份流量搬到内存盘不是没有代价的。在 2 GB 的 APFS 内存盘上：

```
第 1 轮   769 tests 全过    733 MB    37 %    10.95 s
第 2 轮   ENOSPC           1423 MB    72 %
写满后     5 个测试失败     1999 MB    99 %    ENOSPC: no space left on device
```

**内存盘写满就是构建失败，它不会溢出到 swap。** `ram://` 是固定容量的块设备；
swap 由内核 VM 子系统按页管理，用户态无法把某个卷指定为它的溢出目标。
而且卷挂载期间内存一直被持有，不能部分回收，只能清空。

这就是为什么监管是必需的而不是可选的：必须有人在它到 100 % 之前排水。

---

## 插件做了什么

三个机制，因为单独任何一个都盖不住真实的写入。

### 1. 导流

激活时把 DSH 进程的 `TMPDIR` / `TMP` / `TEMP` 指向内存盘。
任何解析 `os.tmpdir()` 的子进程都会继承它，所以从 DSH 里跑的构建和测试写的是内存。
插件卸载时还原。

### 2. 收割

仍然落到原临时目录里的东西 —— 不认 `TMPDIR` 的进程，或者自己算路径的进程 ——
由定时器清扫。匹配 `dsh-*` 且超过 `reapAgeMinutes` 的目录被搬到磁盘上的溢出目录，
并写一份 JSON 报告。

### 3. 监管

launchd 守护（`us.zuos.tmpguard`）盯着内存盘的填充率，越过水位线告警，
空闲时排水到磁盘，并记录每一个事件。

```
DSH 进程 ──TMPDIR──▶ /Volumes/DSHTmp ──水位──▶ 磁盘溢出目录
                          │                        │
                          └────────▶ JSON 报告 ◀───┘
/private/var 残留 ──收割定时器──▶ 磁盘溢出目录
```

---

## 前置条件

### 操作系统

macOS 10.13 或更高版本（APFS 的最低版本）。

### 无需第三方工具

建盘直接用 macOS 自带的 `hdiutil` + `diskutil`：

```bash
DISK_ID=$(hdiutil attach -nomount ram://<扇区数> | head -1 | awk '{print $1}')
diskutil eraseDisk APFS DSHTmp "$DISK_ID"   # 自动挂载到 /Volumes/DSHTmp
```

`ram://N` 按 512 字节扇区计数（2GB = 2000MB = 4096000 扇区）。
`tmpguard.sh` 已内置以上流程，不需要再装 TmpDisk。

> 历史说明：早期版本依赖 [TmpDisk](https://github.com/imothee/tmpdisk) 的 CLI
> （`brew install --cask tmpdisk`，需 2.3.0+ 才有独立建卷的 `tmpdisk` 命令）。
> 后来确认它建盘时跑的同样是这两条原生命令，于是去掉了这层依赖。
> 如果你机器上还留着 `/usr/local/bin/tmpdisk` 软链，可以删掉。

### 守护脚本

插件通过 `tmpguard.sh` 来建卷、查水位、排水。它假定配套目录在
`$DSH_HOME/plugins/dsh-tempguard-plugin/daemon/`，并且已经装成 launchd 守护：

```bash
~/.dsh/plugins/dsh-tempguard-plugin/daemon/install-agent.sh install
```

如果这个脚本不存在，插件会优雅降级：跳过导流，只做收割。

### 排水要占磁盘

排水仍然要花磁盘。每次排水大致按「一遍测试的量」预留空间，
并定期清理 `$DSH_HOME/plugins/dsh-tempguard-plugin/spill`。

---

## 实际效果

| 指标 | 装之前 | 装之后 |
|---|---|---|
| DSH 子进程看到的 `TMPDIR` | `/var/folders/.../T` | `/Volumes/DSHTmp` |
| 系统临时目录体积 | 3.9 GB | 641 MB |
| `/private/var` 里的 `dsh-*` 残留 | 589 个 | 3 个 |
| 首轮收割 | — | **586 个目录** |

完整测试套件在内存盘上：**769 个测试全过，10.95 秒**，
而在普通临时目录上是 14.8 秒 —— 快了约 26 %，因为省掉了磁盘 I/O。

报告写在 `$DSH_HOME/plugins/dsh-tempguard-plugin/logs/`：

- `plugin-<时间>-redirect-applied.json` —— 原临时目录是什么、变成了什么
- `plugin-<时间>-reaped.json` —— 搬走了多少个目录、从哪到哪
- `plugin-<时间>-mount-missing.json` —— 卷不在，跳过导流
- `plugin-<时间>-plugin-unloaded.json` —— 环境变量已还原
- `plugin-<时间>-cleanup-spill-ai.json` —— 手动用模型清理已落盘文件
- `plugin-<时间>-cleanup-spill-ai-failed.json` —— 手动清理没有拿到可用回答
- `report-<时间>.json` —— 守护记录的水位、排水、恢复

一份收割报告长这样：

```json
{
  "at": "2026-11-28T18:19:45.234Z",
  "event": "reaped",
  "from": "/var/folders/r2/tyrkg2w94y7bpc47t_m_fy380000gn/T/",
  "to": "/Users/chi/.dsh/plugins/dsh-tempguard-plugin/spill/2026-11-28T18-19-45-129Z-plugin",
  "moved": 586,
  "candidates": 586
}
```

---

## 配置

改 `cordis.patch.yml` 里插件行的 `config`：

| 键 | 默认 | 含义 |
|---|---|---|
| `mount` | `/Volumes/DSHTmp` | 内存盘挂载点 |
| `redirectProcessTmp` | `true` | 是否重定向进程临时目录 |
| `reapAgeMinutes` | `10` | 残留目录超过多少分钟算超龄 |
| `intervalSeconds` | `60` | 清扫周期 |
| `reapPrefix` | `dsh-` | 要清扫的目录名前缀 |
| `guardScript` | `$DSH_HOME/plugins/dsh-tempguard-plugin/daemon/tmpguard.sh` | 守护脚本入口 |
| `spillRoot` | `$DSH_HOME/plugins/dsh-tempguard-plugin/spill` | 收割的数据放到哪 |
| `reportDir` | `$DSH_HOME/plugins/dsh-tempguard-plugin/logs` | 报告放到哪 |
| `aiCleanup` | `false` | 越过水位线时是否让 AI 决定删什么（关闭则落盘） |
| `aiCleanupThresholdPct` | `90` | 触发清理的内存盘已用百分比（50–99） |
| `aiCleanupModel` | `''` | `provider/model`；留空跟随当前模型 |
| `notifyOnCleanup` | `true` | 每次清理后是否发系统通知 |

---

## AI 清理设置

上面表里最后四个开关是实时生效的。改的位置在应用里
**插件 → `dsh-tmpguard` 这一行 → 配置**；改完下一轮水位检查就用新值，
不重载插件，也不打断正在跑的构建。

| 设置 | 默认 | 含义 |
|---|---|---|
| AI 清理 | 关 | 过阈值时把内存盘清单交给模型，由它决定删什么 |
| 阈值 | 90 % | 触发清理的内存盘已用百分比；50–99 |
| 模型 | 跟随当前 | 可填 `provider/model`；留空跟随你正在用的模型 |
| 清理后通知 | 开 | 每次清理后发一条系统通知 |

**AI 清理默认关闭；关闭时过阈值会把整盘落盘到磁盘，不调用任何模型。**
这是安全底线：不删任何东西，全部搬到溢出目录，可以事后翻看。

打开它只改变「怎么处理」：插件把用量和一级条目清单（按体积降序，最多 40 项）
交给所选模型，模型必须返回一个 JSON 对象列出要删的名字。插件只删自己真的交出去
过的名字，系统元数据目录与插件状态目录永不删，一轮最多删 200 项。回答解析不出
JSON、或者点名了清单上没有的东西，这一轮就一个都不删；没有可用模型或调用失
败时，这一轮退回落盘，而不是把内存盘留满。每次清理（AI 删除或落盘）之后发一条系
统通知；通知发送失败不影响清理本身。

---

## 手动清理已落盘文件

落盘的文件仍然在磁盘上，磁盘占用不会自己消失。运行状态区有一个「用模型清理已落盘
文件」按钮：它把溢出目录（`spillRoot`）里已经落盘的临时文件夹清单交给配置好的清理
模型（`aiCleanupModel` 留空则跟随当前选择），只删除模型从这份清单里点名的相对条目。
清单外的名字、受保护的元数据条目、带 `..` 的路径一律拒绝，删空的桶会顺手收回；
删除是永久的——落盘副本已经是最后一份。

状态快照未知或没有可用模型时按钮不可用。每次运行写一份
`plugin-<时间>-cleanup-spill-ai.json`（失败写 `-failed`），`notifyOnCleanup` 打开时
再发一条系统通知。这是手动动作：不要求打开 `aiCleanup`，也不改变水位策略。

---

## 本插件管理的内存盘

配置页会列出本插件创建或监管的每一块 `ram://` 内存盘：挂载点、容量、已用百分比和来源。
判定依据有三条：配置的 `mount`、守护脚本的 `VOL_NAME`，或插件注册表
（`$DSH_HOME/plugins/dsh-tempguard-plugin/memdisks.json`）里的设备记录 —— 因此插件亲手
创建的卷在重启后依然能被认出来。

**本插件创建的内存盘一律以 `DSHTmp` 前缀命名** —— 这是发现机制，不是命名习惯。DSH
重启后注册表可能丢了、配置的挂载点可能已经失效，但凡是卷名以 `DSHTmp` 开头的已挂载
`ram://` 卷就是本插件建过的，激活时会直接接过去，而不是再建一块把占用的内存翻倍。
不合前缀的名字在创建时直接拒绝，不会被悄悄改写。

守护脚本的 `tmpguard.conf` 受同一条规则约束：`VOL_NAME` 不带前缀时会改写成
`DSHTmp`（若 `MNT` 原本是自动挂载点 `/Volumes/<老名>`，一并改过去）；但**老卷还
挂着的时候不改** —— 那时改名会让守护再建一块，而老卷仍占着内存。

没有受管卷时，页面给出容量输入框（默认取守护 `VOL_SIZE`，上限为物理内存的一半与
16 GB 中较小者）和「创建内存盘」按钮。创建走与守护脚本相同的两条原生命令：
`hdiutil attach -nomount ram://N`，再 `diskutil eraseDisk APFS`，成功后把设备记入注册表。
`eraseDisk` 失败会 detach 建到一半的卷，不留占内存的孤儿。非 macOS 上这一段降级为一行提示。

---

## 它做不到什么

1. **它不能在文件系统层拦截写入。** 内核和 Cordis 都没给用户态提供
   对任意写入的钩子。任何不认 `TMPDIR`、又不在清扫前缀范围内的写入，
   在写入那一刻不会被拦住 —— 只可能在之后被收割掉。
2. **它只覆盖 DSH 进程树。** 其他 App 写入 `/private/var` 不归它管。
3. **内存盘写满仍然会让构建失败。** 监管让它变得不太可能，但不是不可能；
   一次大的突发写入可能错过排水窗口。
4. **排水不是零成本。** 1.4 GB 从内存搬到磁盘大约 4 秒，期间卷被短暂占用。
5. **未排水的内存盘内容会丢**，弹出或重启时消失，这是内存盘的设计。
6. **它治的是症状。** 泄漏本身是 `dsh-site` 那 40 个测试文件缺少清理钩子。
   修掉那个，这每遍 1.1 GB 才根本不会产生。

---

## 目录结构

```
~/Code/dsh-tmpguard-plugin/        本插件（已安装的 bundle，源码）
  index.js                         导流 + 收割
  cordis.patch.yml                 loader 入口与默认值
  locale/{en,zh}.json              显示用元数据
  docs/DETAIL.md                   插件详情页
  icon.svg                         内存条图标

$DSH_HOME/plugins/dsh-tempguard-plugin/   插件自有数据，与其它 DSH 插件
  daemon/                                 （analytics.json、config.yml 等）同级
    tmpguard.sh                    建卷 / 查水位 / 排水 / 状态
    tmpguard.conf                  阈值与路径
    run-on-tmpdisk.sh              在内存盘上跑一条命令
    install-agent.sh               launchd 守护安装器
    README.md                      守护说明
  logs/                            plugin-*.json 与 report-*.json
  spill/                           排水出来的内存盘内容
```
