# 内部接口契约（并行实现用）

本文件固定并行开发时各模块的边界。**改动任何一个签名前先改这里**，否则两边会对不上。

## 目标行为（用户需求）

1. 插件配置页可以选"要不要让 AI 清理"，**默认关闭**。
2. 选"要"：内存盘已用百分比达到阈值时触发清理，阈值**默认 90%**。
3. 触发时挑选"分析和执行清理"的模型，从 DSH 已注册模型列表里选，**默认跟随用户当前选择**。
4. 选"不要"：越过阈值时**默认落盘**（整盘溢写到磁盘，不调模型）。
5. 是否推送通知给用户，**默认打开**。
6. 配置页提供「手动用模型清理已落盘文件」按钮：把溢出目录清单交给同一个模型，
   只删它点名的相对条目；不要求打开 AI 清理，也不改变水位策略。

## 配置字段（`src/host/config.js`，已完成，勿改字段名）

| 字段 | 类型 | 默认 | volatile |
|---|---|---|---|
| `mount` | string | `/Volumes/DSHTmp` | 否 |
| `redirectProcessTmp` | boolean | `true` | 否 |
| `reapAgeMinutes` | number | `10` | 否 |
| `intervalSeconds` | number | `60` | 否 |
| `reapPrefix` | string | `dsh-` | 否 |
| `guardScript` / `spillRoot` / `reportDir` | string | `''`（空=用 $DSH_HOME 推导） | 否 |
| `aiCleanup` | boolean | `false` | **是** |
| `aiCleanupThresholdPct` | number 50–99 | `90` | **是** |
| `aiCleanupModel` | string `provider/model` | `''`（跟随当前选择） | **是** |
| `notifyOnCleanup` | boolean | `true` | **是** |
| `injectOnSurge` | boolean | `false`（默认关闭） | **是** |
| `surgeDeltaMb` | number 1–16384 | `256` | **是** |
| `surgeCooldownMinutes` | number 1–1440 | `10` | **是** |

`parseModelChoice('a/b/c')` → `{ provider: 'a', model: 'b/c' }`（只在第一个 `/` 切）。
`resolveConfig(raw)` 每次调用都重新读 volatile，所以每轮评估现调即可。

## 模块与导出

### `src/host/policy.js` — 纯函数，零 IO（负责人：policy）

```js
export function decideAction({ pct, aiCleanup, thresholdPct, mounted })
// → { action: 'ai' | 'spill' | 'none', reason: string }
// !mounted            → none,  'mount-missing'
// pct < thresholdPct  → none,  'below-threshold'
// aiCleanup           → ai,    'threshold-ai'
// 否则                 → spill, 'threshold-spill'

export function buildPrompt({ usage, entries, maxDeletions })
// → string。中文提示词：给出总量/已用/阈值/条目列表，要求"只输出一个 JSON 对象，
//   形如 {"deletions": ["名字", ...], "rationale": "一句话"}"，并强调只能从给定名字里选。

export function buildSpillPrompt({ spillRoot, totalMb, entries, maxDeletions })
// → string。已落盘条目的提示词：说明删除永久、不可恢复，列出「桶/条目」相对名，
//   同样要求只回一个带 deletions 的 JSON 对象。

export function parseReply(text, { allowedNames, maxDeletions })
// → { deletions: string[], rationale: string }
// 容忍 ```json 代码围栏与前后说明文字；只保留 allowedNames 内的名字；
// 去重；超过 maxDeletions 截断。无法解析时抛出 Error，message 里带原因码
// ('no-json' | 'bad-shape' | 'empty')，由调用方记录。
```

### `src/host/memdisk.js` — 内存盘清点与创建（负责人：runtime）

```js
export async function collectMemdisks({ mount, confPath, registryPath, exec, usageOf, platform })
// → { supported, error, volumes: RamDisk[], others, configuredMounted, limits, registryPath }
// hdiutil info -plist → 只留 ram:// 镜像 → 按挂载点/卷名/注册表归类 → 量受管卷用量

export async function createMemdisk({ sizeMb, name, mount, registryPath, exec, sleep, limits })
// → { ok, name, mountPoint, device, sizeMb, sectors, mounted, recorded, diskutilArgs, error, detail }
// attach -nomount ram://(sizeMb*2048) → diskutil eraseDisk APFS → 确认挂载 → 写注册表
// 容量/卷名先校验；attach 失败带 stderr；erase 失败 detach 刚建的卷；非 macOS 返回 unsupported

export async function memdiskLimits({ exec, confPath }) // → { minMb, maxMb, defaultMb }
// maxMb = min(物理内存一半, 16GB)，defaultMb 取守护 conf 的 VOL_SIZE

export const MEMDISK // { minMb, maxMb, defaultMb, registryCap, namePrefix: 'DSHTmp', mountRetries, mountRetryDelayMs }

export function resolveStartupMount({ mount, execFileSync, existsSync, statSync })
// → { mount, source: 'configured'|'adopted'|'none', name, volume|null }
// 激活时同步解析挂载点：配置可用则用之，否则按 DSHTmp 前缀接回已有卷

export function findAdoptableMount(disks, { mount, prefix })  // → RamDisk|null
export function nameHasPrefix(name, prefix)                    // → boolean，大小写不敏感
export function volumeNameProblem(name)                        // → '' 合规；否则一句原因
export function pickVolumeName(base, takenNames, prefix)       // 不合前缀返回 ''

export function parsePlist(text) / parseRamDisks(text) / classifyRamDisks(disks, opts)
export function parseRegistry(text) / mergeRegistry(reg, entry) / readRegistry(path) / writeRegistry(path, reg)
export function normalizeSizeMb(raw, limits) / pickVolumeName(base, takenNames) / parseVolumeSize(raw)
```

`src/host/plist.js` 持有最小 XML plist 解析器（零依赖），`memdisk.js` 重导出 `parsePlist`。

注册表 `$DSH_HOME/plugins/dsh-tmp-memdisk/memdisks.json`：`{ version: 1, disks: [{ device, mount, sizeMb, createdAt }] }`，封顶 32 条。所有对外 IO 走注入的 `exec`，测试用假 exec，不建真卷。

### `src/host/guard-conf.js` — 守护 conf 同步

```js
export function syncGuardConf(dirs, cfg, deps)
// → { synced, changed: string[], warnings: string[], path }
// 接管 WARN_PCT / CRIT_PCT 与 VOL_NAME（见下）；deps.isMounted 仅测试注入

export function guardThresholds(cfg)              // → { warn, crit }
export function rewriteConf(text, key, number)    // 数字值，保留行尾注释
export function rewriteConfString(text, key, str) // 字符串值，保留引号风格
export function readConfValue(text, key)          // → 去引号去注释的值
export const syncGuardThresholds = syncGuardConf  // 旧名别名
// VOL_NAME 不带 DSHTmp 前缀时改名为 DSHTmp；MNT 若为 /Volumes/<老名> 一并改；
// 老卷仍挂载时拒绝改名并 warn（否则守护会另建一块，内存翻倍）。
```

### `src/host/usage.js` — 只读测量（负责人：runtime）

```js
export async function readVolumeUsage(mount)         // → VolumeUsage（mounted:false 时各数为 0）
export async function listVolumeEntries(mount, { limit }) // → VolumeEntry[]，按 mb 降序
export async function listSpillEntries(spillRoot, { limit }) // → SpillEntry[]，按 mtime 从旧到新
export async function readSpillStats(spillRoot)      // → { spillMb, spillEntries }
export async function countReports(reportDir)        // → number
```

### `src/host/spill.js` — 落盘（负责人：runtime）

```js
export async function spillVolume({ mount, spillRoot, reason })
// → { moved: number, spilledMb: number, dest: string }
// 把内存盘一级条目 mv 到 spillRoot/<时间戳>-<reason>/，跳过 PROTECTED_NAMES。

export async function executeSpillDeletions({ spillRoot, names })
// → { deleted: string[], freedMb: number, failed: string[], prunedBuckets: number }
// 只删 spillRoot 下「桶/一级条目」两段相对名；拒绝 ..、绝对路径、单段名与保护名；
// 删空的桶用 rmdir 收回。单个条目删不掉记为 failed，不中断其余。
```

### `src/host/spill-ai.js` — 手动清理已落盘文件（负责人：runtime）

```js
export async function cleanupSpilledWithAi({ getConfig, dirs, note, ctx, resolveSelection, service })
// → 与 /run 同形状；action 'spill-ai'。空清单视为没有可安全删除的条目（不是失败），
//   无模型 / 模型失败时一个都不删；成功写 cleanup-spill-ai 报告并按配置发通知。
```

### `src/host/ai.js` — 模型调用与删除执行（负责人：runtime）

```js
export async function requestCleanupPlan({ llm, selection, usage, entries, timeoutMs, prompt })
// → { ok: true, deletions, rationale } | { ok: false, error: string }
// prompt 缺省时按内存盘用量与条目构造；手动清理落盘文件时由调用方传入 buildSpillPrompt 的结果。
// llm.stream({ provider, model, messages: [{role:'user', content:[{type:'text',text:...}]}] })
// 收集 text-delta，等 finish；finish.kind !== 'stop' 视为失败。

export async function executeDeletions({ mount, names })
// → { deleted: string[], freedMb: number, failed: string[] }
// 只删 mount 下一级、名字在 names 里、且不在 PROTECTED_NAMES 内的条目。
```

### `src/host/notify.js`（负责人：runtime）

```js
export async function notifyUser({ title, message }) // → boolean，非 darwin 直接 false
```

### `src/host/routes.js`（负责人：runtime）

```js
export function registerRoutes({ ctx, buildState, runOnce, clearSpill, cleanSpill, createVolume, logger }) // → () => void
// GET  ROUTE_STATE      → StateSnapshot JSON
// POST ROUTE_RUN        → RunResult JSON（内部调 runOnce()）
// POST ROUTE_CLEAR_SPILL→ { cleared: number, freedMb: number }
// POST ROUTE_CLEAN_SPILL_AI → { action: 'spill-ai', deleted, freedMb, model, rationale, error }
// POST ROUTE_MEMDISK_CREATE → CreateMemdiskResult（body: { sizeMb, name? }）
// 五条都用 auth: 'required'；ctx.webServer 缺失时静默跳过并记一笔日志。
```

### `index.js` — 装配（负责人：lead，勿改）

由 lead 编写：重定向、定时 tick、收割、串起 routes 与上面各模块。

### 浏览器半（负责人：client）—— `client.js` 由 `src/client/*.js` 构建

`scripts/build-client.mjs` 把 `src/client/{copy,util,styles,hooks,components,main}.js`
按顺序拼接成 `client.js`（lazy-CJS 工厂，`window.__ModuleLoader__.load({ id, factory(require) })`）。
片段之间共享同一作用域，不用 import；`React` / `h` 由 `main.js` 的工厂在激活时填入。
不 import 任何 Harness 包，只用 `require('react')`。注册：

- `plugins.row.config`，key `dsh-tmp-memdisk#dsh-tmp-memdisk`
- `plugins.bundle.config`，key `dsh-tmp-memdisk`

数据来源：`ctx.configForms.get('dsh-tmp-memdisk')` 读写 volatile 字段；
`fetch('/dsh-tmp-memdisk/state')` 读状态（同源，带 cookie 即可）。

## 测试

每个模块先写 `test/<模块>.test.js`（`npm test` 即 `node --test test/`），再写实现。
`npm run build` 重新生成 `client.js`，`npm run check` 校验产物与源码一致并跑全量测试。纯函数模块必须覆盖：
正常、边界（阈值两侧、空条目、超长回答）、失败（无卷、解析失败、缺模型）。
