# 决策记录（append-only）

本文件按时间追加，记录已经做掉的决定与代价。改主意时新加一条并注明取代哪一条，
不删旧条目 —— 读的人需要看见当时为什么那么选。

## 2026-12-01 · 排水改成「只搬陈旧条目」，并给卷本体加收割与溢出 GC

- **决定**：回收策略从「越线且空闲 → 整盘搬走」改成「按年龄切 + 不看空闲」：
  - 新模块 `src/host/reclaim.js`（纯函数）统一判断：`staleEntries` 选陈旧条目、
    `planDrain` 定「这一轮动不动」、`planReap` 定「日常打扫的批量门槛」、
    `planSpillPrune` 定溢出目录的删除名单；
  - `src/host/spill.js` 新增 `spillStale`（只搬 `>= reapAgeMinutes` 的条目）与
    `pruneSpill`（溢出目录按保质期 7 天 + 总量 2048MB 清理）；
  - `engine.runSpill` 改走 `spillStale`：越线但一个陈旧条目都没有时，`action=none`
    且 `reason=no-stale`，并明确通知「内容都是刚写的，本轮不搬」；
  - `index.js` 每轮新增两件事：`spillStale(minCount=200)` 收割内存盘本体、
    `pruneSpill` 给溢出目录做 GC；
  - 守护脚本 `daemon/tmpguard.sh` 同步同一套规则：`collect_stale` / `reap_stale` /
    `prune_spill`，`do_drain` 只搬陈旧条目并搬到 `LOW_PCT=40` 就停手，
    CRIT 分支不再等 `active_writer`（要搬的本来就已经死了）。
- **理由**：2026-12-01 在两个一次性 96MB 内存盘上用**真实守护脚本**复现了两件事：
  1. 持续写入（每 0.2s 2MB）时，「等空闲」永远不成立，守护全程只打印
     「CRITICAL 但仍有写入活动，等空闲再排水」，写入方在 9.4 秒后第 46 个文件
     （92MB / 97%）拿到 `ENOSPC`。两个会话同时跑测试时这就是必然结果。
  2. 真排水把正在跑的目录一起搬走：进程已打开的 fd 还能写，但之后每次 `open()`
     都是 ENOENT——14 秒写入里 94 次尝试失败 60 次。排水本为保护测试，结果成了
     打断测试。修完后同一个实验：`drain` 移动 0 项，写入方 92 次写 **0 次失败**。
- **代价**：内存盘写满时不再有「整盘倒到磁盘」这条兜底——如果卷上全是新鲜内容
  （真的一直在写），现在会明确报 `no-stale` / `critical-no-stale` 而不是搬空它。
  这是刻意的：搬空会打断正在跑的任务，而「容量不够」该由用户加容量或减少并发，
  不该由守护替它删/搬活数据。溢出目录现在会被删（旧行为是永久保留），
  靠 2048MB + 7 天兜住可回滚窗口。
- **顺带修**：`VOL_SIZE` 写 2GB 而实际卷只有 500MB（`df` 实测），conf 已校正为
  500MB；`daemon/tmpguard.sh` 之前**不在仓库里**（`git ls-files` 无此文件），
  只能靠人记得同步，本次一并纳入版本管理。
- **验证**：`npm test` 342 项全绿（新增 `test/reclaim.test.js` 12 例、
  `test/spill-stale.test.js` 5 例；`test/engine.test.js` 的 4 个「整盘落盘」用例
  按新契约改写为「只搬陈旧条目」，并新增「全是新鲜 → no-stale 不搬」）。
  真机安装后守护日志出现 `收割：搬走 200 个陈旧条目`，卷条目 4222 → 3949。

## 2026-11-29 · 创建内存盘入口只在找不到 DSHTmp 盘时出现

- **决定**：配置页的容量输入框与「创建内存盘」按钮不再常驻；由纯函数
  `canCreateMemdisk(memdisks)` 决定——清点结果里出现名字以 `DSHTmp` 前缀开头
  （大小写不敏感）或带 `matchedByPrefix` 标记的卷，或清点还没读到（`volumes`
  字段缺失），都不渲染创建入口及容量提示。只有明确"没有受管卷"时才显示。
- **理由**：用户指出创建功能只应在找不到 `DSHTmp` 开头的 memdisk 时才出现。
  卷名前缀是重启后找回已有盘的约定；既然已经有一块这样的盘，再给出创建按钮只会
  让人误建第二块，凭空多占一份内存（2GB→4GB）而用户看不到。状态未知时先不给，
  避免在"还不知道有没有盘"的空档误建。
- **代价**：用户想再建一块更大的盘时，得先卸载/删除现有的 `DSHTmp` 盘才会出现
  入口——这是刻意的门槛；已有盘时配置页只剩列表，不再有"建一块"的快捷方式。
  HTTP 创建路由与 `createMemdisk()` 本身未改，仍可被程序化调用；本决定只约束 GUI。
- **验证**：先写红测 `test/memdisk-create-ui.test.js`（8 例：未知状态/有前缀卷/
  大小写/matchedByPrefix/只有别人卷/空表/默认前缀），初始报 `canCreateMemdisk is
  not defined`；实现后 8/8 通过。`test/client.test.js` 加静态断言防止创建块脱离条件。
  `client.js` 重新构建，`npm test` 225 项全绿。

## 2026-11-29 · 手动清理已落盘文件复用同一个模型，不自动执行

- **决定**：配置页新增「用模型清理已落盘文件」按钮，走独立路由
  `POST /dsh-tmpguard/spill/ai-clean`；清单是 `spillRoot/<桶>/<条目>` 的相对名，
  模型只从本轮清单里选，删除前再按两段路径与保护名白名单校验。
- **理由**：溢出目录在磁盘上，自动清理只处理内存盘，磁盘占用不会自己下降。手动
  触发把「要不要删、什么时候删」交给用户；复用 `aiCleanupModel` 避免再增加一个
  模型字段。删除是永久的（落盘副本已是最后一份），所以没有可用模型时直接返回
  `no-model`，绝不猜。
- **代价**：模型每次只能看到最旧的 40 个条目；溢出目录很大时要分几轮点。手动动作
  不进水位策略，`lastRun` 不记录它，结果只在按钮旁展示、并写进报告。

## 2026-11-29 · AI 清理默认关闭，关闭时整盘落盘

- **决定**：`aiCleanup` 默认 `false`。越过阈值时默认行为是整盘溢写到磁盘溢出
  目录，不调用任何模型。
- **理由**：默认配置若让模型拿到删除文件的能力，一旦判断错，损失是用户看不见的
  —— 内存盘上的构建产物可能还在被别的进程使用。把「默认不删」作为底线，想要更
  聪明的清理必须自己打开并选模型。这也符合保守优先：落盘是可回退的（文件还在溢
  出目录里），删除不是。
- **代价**：默认状态下每次越线都整盘搬到磁盘，磁盘占用和搬移时间都要付；用户得
  主动读一次配置页才知道有 AI 清理这回事。

## 2026-11-29 · 阈值用「内存盘已用百分比」而不是绝对 MB

- **决定**：`aiCleanupThresholdPct` 是百分比（范围 50–99，默认 90），不是 MB 数。
- **理由**：守护脚本 `tmpguard.sh` 的水位口径就是百分比，两套阈值用不同单位会互
  相打架（守护按 85 % 排水、插件按 1.8 GB 清理，换一块 4 GB 的盘就对不上了）。
  百分比还能在换盘大小后不用重新调参。
- **代价**：百分比对小盘不敏感 —— 512 MB 的盘 90 % 只差 51 MB，一次大写入就可能
  直接跨过 100 %。想更早介入只能把阈值往下调。

## 2026-11-29 · 模型选择存 `provider/model` 单字段，不用两个字段

- **决定**：`aiCleanupModel` 是一个字符串，空串表示跟随用户当前选择；解析时只在
  **第一个** `/` 处切分。
- **理由**：配置页表单的字段是标量，两个联动字段（provider 下拉 + model 下拉）
  需要级联刷新，在配置页框架里成本高且容易不同步。模型 id 本身可能带 `/`
  （例如 `Qwen/Qwen3.8-Flash-Next`），只在第一个 `/` 切分能同时容纳这种情况。
- **代价**：字段本身不防错 —— 拼错的 provider 要到下一轮评估才以「模型不可用」
  暴露。配置页的下拉是为了避免手输，但手写 `cordis.patch.yml` 的人没有这层保护。

## 2026-11-29 · 四个实时开关用 `volatile()` 而不是普通字段

- **决定**：`aiCleanup`、`aiCleanupThresholdPct`、`aiCleanupModel`、
  `notifyOnCleanup` 声明为 `volatile()`；`mount`、周期与路径仍是普通字段。
- **理由**：这四个是用户在配置页上当场会拨的开关。`volatile()` 字段由 Loader 以
  `{ get() }` 引用交给插件，每轮评估现读，改完立即生效 —— 不用重载插件，也就不会
  打断正在跑的构建（重载会重建定时器并还原环境变量）。`mount` 与周期参与重定向和
  定时器的构造，本来就必须重载，不假装它们能热改。
- **代价**：配置项分成两类，文档必须标清楚哪个是实时生效的；`resolveConfig()`
  每次评估都要重读一遍（成本可忽略，但读 volatile 时可能抛错，必须带回退值）。

## 2026-11-29 · AI 的输入与输出都设上限，删除前过白名单

- **决定**：交给模型的条目清单封顶 `ENTRY_LIMIT = 40` 项（按体积降序）；一次最多
  接受 `AI_MAX_DELETIONS = 200` 项删除；删除前按「本轮交给模型的名字 + 受保护名
  单」校验；解析不出 JSON、或名字不在清单里，本轮按失败处理、一个都不删。
- **理由**：模型会幻觉。没有上限时一句「清空内存盘」就可能被照办；有了上限，最坏
  情况也只是删掉本轮清单里真实存在的那几项。`.fseventsd` 之类的系统元数据目录和
  插件自己的状态目录必须在可删集合之外，否则系统行为或插件自身状态会被破坏。
- **代价**：条目多于 40 个时模型看不到最小的那些，「按清单删」会先漏掉它们；一轮
  最多删 200 项意味着极端膨胀下要分几轮。这些是有意的截断，不是 bug。

## 2026-11-29 · 清理通知默认打开，发送失败静默

- **决定**：`notifyOnCleanup` 默认 `true`，每次清理后发一条系统通知（macOS 走
  `osascript`）；发送失败只丢这一条通知，不改变清理结果，也不记成失败。
- **理由**：清理是可能丢数据的动作，用户应当被告知；但通知不是关键路径 —— 没有通
  知权限、非 macOS、`osascript` 报错都不该让一轮已经腾出空间的清理被记成失败。
- **代价**：默认状态下每次越线都会弹通知，越线频繁的机器会有点吵；关掉它就得自己
  去 `logs/` 翻报告。非 macOS 上通知恒为 false，这个开关在那里等于无效。

## 2026-11-29 · 激活时同步守护脚本的水位，不只在校验周期里同步

- **决定**：插件激活时立刻改写 `tmpguard.conf` 的 `WARN_PCT` / `CRIT_PCT`：
  `WARN_PCT=100` 让守护不在用户阈值之前动手；AI 清理关闭时 `CRIT_PCT` = 用户阈值
  （这就是「默认落盘」），打开时 = 阈值 + 5 作为模型卡住时的兜底闸。
- **理由**：守护自己的默认水位是 55/80，80 % 就强制排水 —— 用户把阈值设成 90 时
  永远等不到 AI 清理，功能等于没做。两套水位必须由同一份配置驱动。同步写在
  `apply` 里而不是只放在第一个 tick：tick 要等 5 秒，而启动时内存盘可能已经接近
  阈值。
- **代价**：插件会改写用户主目录下守护脚本的配置文件。为了可回退，第一次改写前留
  `tmpguard.conf.bak-first-sync`；用户手改这两行会在下一轮被覆盖，其余行与注释
  原样保留。

## 2026-11-29 · 点开头的条目一律不清理，不靠枚举黑名单

- **决定**：`isProtectedEntry()` 对任何以 `.` 开头的名字返回 true，再加一份显式的
  `PROTECTED_NAMES`（含 `.tmpdisk`）。AI 的删除白名单、条目清单、落盘三处共用同
  一个判断。
- **理由**：实测内存盘根下会一直出现 `.DS_Store` 与 TmpDisk 自己写的 `.tmpdisk`。
  前者无害但会让模型分心，后者是卷的元数据 —— 搬走或删掉会让卷看起来不属于任何
  RAM disk。守护脚本 `do_drain()` 本来就是跳过所有 `.*` 的，枚举黑名单永远会漏，
  按前缀判断才不会漏。
- **代价**：如果某个工具真的在内存盘根下用点开头放临时产物，它不会被自动清理。
  这个风险比误删卷元数据小得多。

## 2026-11-29 · 引擎的用量读取走注入探针，测试不依赖真实磁盘水位

- **决定**：`createEngine()` 接受 `probe.readUsage` / `probe.listEntries`，默认是
  真实的 `statfs` 与 `du`。`index.js` 不传，测试注入确定值。
- **理由**：最初引擎直接调 `readVolumeUsage()`，于是四个「越过阈值」的测试依赖
  「跑测试时 TMPDIR 落在多满的盘上」—— 插件会把 TMPDIR 重定向到空内存盘，那时
  pct 恒为 0，测试就红。判定逻辑不该和宿主机磁盘状况耦合。
- **代价**：多了一层间接。换来的是一条能稳定复现的测试：把 pct 注入成 95，落盘与
  AI 两条分支都确定会走。

## 2026-11-29 · 浏览器半拆成源码片段 + 构建产物

- **决定**：`client.js` 改为 `scripts/build-client.mjs` 从 `src/client/{copy,util,
  styles,hooks,components,main}.js` 顺序拼接生成，产物带 `GENERATED` 标记，并在
  测试里校验产物与源码一致（`--check`）。
- **理由**：单个手写文件涨到 900 行，已经超过本项目「单文件 500 行」的预算，后续
  没人敢改。浏览器的 module system 只把 `require` 交给工厂，所以片段只能拼接、
  不能用 import —— 这与同日落地的 `dsh-yazi` 的做法一致，同一套心智模型。
- **代价**：多一个构建步骤，改浏览器半必须跑 `npm run build`；忘了跑会被
  `npm test` 里的 `--check` 抓住。产物仍随包发布，用户端不需要构建。

## 2026-11-29 · 入口声明 webServer 为硬依赖，配置页状态接口才能注册

- **决定**：`index.js` 顶部 `export const inject = ["webServer"]`。
- **理由**：配置页每 15 秒请求 `GET /dsh-tmpguard/state`，但三条路由一直没注册，页面因此显示「状态接口不可用：HTTP 404」。根因是 Cordis 对未声明 inject 的服务属性访问会抛 `cannot get property "webServer" without inject`；`routes.js` 的 `resolveServer()` 把这个异常吞成「没有 webServer 服务」并跳过注册，插件主体照常运行，只有 HTTP 接口消失。声明 inject 后，`ctx.webServer` 在服务 ready 时可用，路由得以注册。实测修复后：未注册路径返回 404，而 `/dsh-tmpguard/state`、`/run` 均返回 401（auth required），证明接口已存在。
- **代价**：`webServer` 变成硬依赖——没有加载 Web 载体的纯 CLI 场景插件将无法激活。当前插件本就依赖配置页承载实时开关与手动检查，这个取舍可以接受；若日后要支持无 Web 场景，应改成 `ctx.inject(["webServer"], mount)` 的可选挂载。

## 2026-11-29 · 浏览器半整体包进 IIFE，不与同页插件共用一个全局词法作用域

- **决定**：`scripts/build-client.mjs` 把 6 个源码片段拼好后整体包进
  `(function () { … })()`，`window.__ModuleLoader__.load` 仍在这层闭包里调用；
  产物不再向页面贡献任何顶层绑定。
- **理由**：Host 用 classic `<script>` 注入客户端半，同一页面里所有插件的顶层
  `const` / `let` 共享**同一个全局词法环境**（与模块系统无关，模块 id 写对也救不了）。
  本产物原先在顶层声明 58 个名字，其中 `CSS`、`DICT`、`EN`、`NS`、`PACKAGE_NAME`、
  `STYLE_ID`、`ZH`、`ensureStyles`、`makeT` 9 个与同源的 `dsh-yazi` 重名 —— 客户端半
  正是照 yazi 的拼接式做法写的。yazi 先加载时，本产物在编译期抛
  `SyntaxError: Identifier 'PACKAGE_NAME' has already been declared`，整份脚本被
  丢弃，`load` 一次都没执行，Host 只能报 `could not load "@local/dsh-tmpguard" …
  loaded without registering`。这句话看起来像包名写错，实际与模块 id 无关。
- **代价**：产物多一层闭包（约 20 字节）与缩进，DevTools 里看不到内部常量；换来的是
  与任意同页插件共存。`test/client-scope.test.js` 用真实撞过的 9 个名字做前置声明，
  覆盖「重名仍能注册」与「产物不占用全局词法名字」两条。

## 2026-11-29 · 配置页清点本插件的 memdisk，缺失时按容量创建

- **决定**：配置页的状态区列出系统里由本插件创建或管理的 `ram://` RAM disk（挂载点、容量、已用百分比、来源）；没有受管卷时给容量输入框与"创建内存盘"按钮，走 `hdiutil attach -nomount ram://N` + `diskutil eraseDisk APFS`，成功后记入本插件注册表。
- **理由**：此前卷只在守护脚本里建、配置页看不到它，用户不知道内存盘是否存在、多大、谁建的，缺卷时也没有界面入口，只能手动调脚本。清点把"现在有没有盘"变成配置页可读的事实，创建按钮让"没有就建一块"不用离开 GUI。
- **代价**：插件多了一条会实际建卷的路径，必须自己兜住容量上限（物理内存一半、16GB 硬顶）、卷名冲突、失败清理（attach 成功后 erase 失败要 detach）与非 macOS 降级；这些分别由 `normalizeSizeMb` / `pickVolumeName` / 创建流程的 detach / `supported:false` 承担。注册表新增 `memdisks.json`，封顶 32 条。

## 2026-11-29 · 卷名强制 `DSHTmp` 前缀，作为重启后的发现机制

- **决定**：本插件创建的 memdisk 卷名一律以 `DSHTmp` 开头，不合规的名字在创建时直接拒绝（错误文案写明要求），不做"悄悄加前缀"的兜底。插件激活时先按这个前缀扫 `hdiutil info`，找到已挂载的 `DSHTmp*` 卷就把 `TMPDIR` 接过去，而不是新建。
- **理由**：DSH 重启后注册表可能丢失、配置的挂载点可能因为卷被卸载而失效。若没有约定，唯一的判断依据是配置与注册表，两者都失效时插件只能再建一块卷——原来的 2GB 还挂在系统里，相当于内存翻倍占用，而用户完全看不到这件事。卷名是 `hdiutil info` 里稳定存在的事实，用它当约定最可靠。
- **代价**：用户不能给卷起任意名字（`DSHTmpBig` 可以，`TmpExtra` 不行）；启动时多一次 `execFileSync('hdiutil', ['info','-plist'])`（实测约 16ms，同步执行以赶在重定向之前定下挂载点）。拒绝而非自动加前缀是刻意的：静默改名会让调用方以为自己起的名字生效了。

## 2026-11-29 · 守护 conf 的 VOL_NAME 也强制前缀，但老卷挂载时拒绝改名

- **决定**：`syncGuardConf` 在同步阈值之外接管 `tmpguard.conf` 的 `VOL_NAME`：不带 `DSHTmp` 前缀就改写成 `DSHTmp`，`MNT` 为 `/Volumes/<老名>` 时一并改到 `/Volumes/DSHTmp`，自定义 `MNT` 不动。**若按老名字命名的卷仍在挂载，则本轮跳过改名**，只写 `guard-conf-warning` 报告。
- **理由**：守护建的卷如果叫别的名字，"按名字找回"就会漏掉一类卷，用户还得靠配置与注册表兜底——而这两者恰恰是重启后最容易失效的。所以守护的卷名也必须落在同一约定下。但直接在老卷挂载期间改名是危险的：守护的 `volume_mounted` 检查的是 `MNT`，改名后它看不到老卷，会再建一块 `DSHTmp`，于是 2GB 变 4GB，而用户完全不会察觉。跳过并报告是唯一安全的时机选择。
- **代价**：改名可能延迟到老卷卸载之后，期间 conf 仍是不合规的名字（有 warning 可查）。自定义 `MNT` 路径不在 `/Volumes` 下时不跟着改，可能出现 `VOL_NAME=DSHTmp` 与自定义 `MNT` 并存——不过那种配置下 `diskutil eraseDisk` 本来也不会挂到自定义路径，已经不是本插件能修好的问题。

## 2026-11-29 · 完整重命名为 dsh-tmp-memdisk，数据目录随之迁移

- **决定**：插件从 `dsh-tmpguard`（包名 `@local/dsh-tmpguard`，数据目录
  `dsh-tempguard-plugin`）全面改名为无作用域的 `dsh-tmp-memdisk`；包名、patch row
  id/name、`PLUGIN_ID`/`PACKAGE_NAME`、Client 模块 id、configForms 行键、HTTP 路由、
  `DATA_DIR_NAME` 与文档全部对齐。数据目录迁到 `$DSH_HOME/plugins/dsh-tmp-memdisk/`，
  并同步改写守护脚本、`tmpguard.conf`、launchd plist 里的硬编码路径。旧 profile 行
  已删除，新插件经 `install_bundle` 重新链接。
- **理由**：用户明确要求「删除以前的 dsh-tmpguard，使用这个新的名字」并选择「完整
  重命名」；无作用域包名与本机其他本地 bundle（如 dsh-yazi）一致，能让
  `node_modules` 软链名、patch `name` 与 Client 注册 id 三者自然相等，避免加载失败。
- **代价**：`/Volumes/DSHTmp` 卷标、`us.zuos.tmpguard` launchd 标签及 `tmpguard.sh`
  文件名保持不变——它们只是内部实现细节，改名需要停守护、改卷、重建注册表，收益
  不抵风险。历史 DECISIONS/LESSONS 条目保持原样，不追溯改写旧名。
- **配置延续**：新 patch 保留旧 profile 的调校值 `aiCleanup: true` 与
  `aiCleanupModel: tokenplus/deepseek/deepseek-v4.1-flash-1017`，避免换名导致行为回退。

## 2026-11-29 · 面向非技术用户把「落盘」改成「保存到硬盘」

- **决定**：配置页/通知里的中文文案不再用术语「落盘 / 已落盘」，统一换成
  「保存到硬盘 / 已保存到硬盘」。涉及 `src/client/copy.js` 的 ZH 字典
  （按钮、空状态、提示、理由、通知开关）、`locale/zh.json` 的插件描述，
  以及 `src/host/engine.js` 的系统通知标题/正文。
- **理由**：`已落盘` 容易被不懂技术的用户误读成「存进了 memdisk」。插件本来就
  与内存盘（memdisk）打交道，「保存到硬盘」明确说明数据被搬到磁盘，不丢，
  消除歧义。保持英文文案（spill / spilled to disk）不变，因为它本身已明确是磁盘。
- **代价**：`src/host/policy.js` 给清理模型的提示词仍用「已落盘」，那是模型内部
  输入、用户看不到，且测试依赖该措辞，故不改；代码注释同理保留。
- **验证**：先写红测 `test/client.test.js`（断言新文案且产物不含裸「已落盘」），
  改源码后 `node scripts/build-client.mjs` 重新生成 `client.js`，`npm test`
  216 项全绿。

## 2026-11-29 · 容量激增时向活跃 Agent 注入清理提示，默认关闭

- **决定**：新增 `injectOnSurge`（默认 `false`）、`surgeDeltaMb`（默认 256）、
  `surgeCooldownMinutes`（默认 10）三个 volatile 字段。每个 tick 读一次内存盘用量，
  相对上次采样的增量达到阈值且不在冷却期时，向所有活跃 Agent 用 `agent.inject()`
  注入一条 identified user message，提醒完成任务后清理测试/构建产物。注入不唤醒
  driver，不打断当前工作。
- **理由**：用户遇到「测试后留下一大堆文件」的问题，现有 AI 清理只看**绝对水位**
  （默认 90%），从 20% 冲到 60% 这种激增不会被捕获，而那正是测试刚产生大量文件的
  时刻。AGENTS.md 的常驻提示只在会话读到它时生效，且无法对应「这一次激增」。
  `agent.inject()` 走已有的 `agent/inbox/spliced` 日志通道，事件可重放、不污染
  system prompt、也不自造新事件类型。
- **代价**：DSH 的 initiator scope 是 process-local 的，定时器无法知道「造成写入的
  那个 Agent」，第一版只能注入给所有活跃会话，可能提醒到无关的会话。冷却期与增量
  阈值都是估计默认值，太敏感会刷屏、太迟钝会漏报；因此默认关闭，由用户按机器情况
  调。重启后第一次采样没有基线，不会误报。
- **验证**：先写红测 `test/surge.test.js`、`test/agent-inject.test.js` 与 config/apply
  断言，确认 5 项失败（模块与字段不存在）；实现后 242 项全绿，`client.js` 重建且
  `--check` 通过。
## 2026-11-29 · 按运行环境自动选择内存盘驱动，新增 Linux/Windows 支持

- **决定**：引入 `src/host/platform.js`（纯函数探测）+ `src/host/dispatcher.js`（统一
  入口）+ `src/host/drivers/{darwin,linux,win32}.js`（三套驱动）。`index.js` 在 apply
  时探测一次，把 dispatcher 作为 probe 注入 engine；状态接口与创建口都走它。
  macOS 仍直接复用 memdisk.js 的 hdiutil/diskutil 实现（注入 darwinCollect/darwinCreate），
  行为逐字不变。Linux 用 tmpfs 挂载（需 root/CAP_SYS_ADMIN），Windows 用 ImDisk
  虚拟内存盘（需装驱动 + 提权），工具缺失时 supported=false + 原因，安静降级。
- **理由**：用户指出 hdiutil 是 macOS 专属命令，希望 Linux/Windows 也能用，并希望
  插件自己判断运行环境来选工具。三套驱动的差异集中在各自的命令形状与清点来源，
  其余策略（水位、落盘、AI 清理、收割）完全复用，不能为跨平台重写一遍。
- **代价**：Linux 建 tmpfs 要提权、Windows 要用户自行装内核驱动（插件不代装）；
  tmpfs 没有卷标、ImDisk 的 `imdisk -l` 不输出卷标，所以两边靠挂载目录 basename /
  格式化卷标的 `DSHTmp` 前缀来认领，约定更依赖命名而非注册表。新增 6 个文件、
  56 项测试，全量 281 项通过；`npm run check` 通过；client.js 已重建。

## 2026-12-01 · 容量非法只灰「创建」按钮，输入框永远保持可编辑

- **决定**：`MemdiskSection` 的容量输入框，`disabled` 只看 `createState.running`，
  不再掺 `!sizeValid`；越界时给输入框加 `aria-invalid="true"` 与 `.dstg-number-invalid`
  描边，范围提示下面补一行 `memdisk.sizeInvalid` 说明为什么点不动，「创建内存盘」
  按钮仍旧在非法时禁用。空草稿（`''`）不报红，只在按钮上体现。
- **理由**：用户删掉默认的 2000 想输 500，敲下 `5` 的那一瞬间值低于 `minMb=64`，
  输入框被自己禁用，键盘事件全丢，字打不下去也删不掉。用「禁用控件」表达校验
  失败，等于把「还没输完」当成「已经输错」；而用户要修正恰恰需要这个控件保持
  可用。校验态交给提交那一侧（按钮 + 文案 + 视觉标记）。
- **代价**：非法时按钮灰着但输入框看着仍可改，用户得读那行提示才知道为什么不能
  创建；`type=number` 的 `min` / `max` 保留，浏览器原生 `:invalid` 与自绘描边并行，
  不做额外拦截，也不自动把非法值夹到边界（那会篡改用户意图）。
- **验证**：新增 `test/memdisk-size-input.test.js`——按构建顺序求值片段、覆盖 `h`
  与 `React` 句柄，直接渲染 `MemdiskSection` 模拟 `2000 → '' → '5' → '50' → '500'`
  连续输入。先红（5 项失败）后绿；`client.js` 重建，全量 287 项通过。

## 2026-12-01 · 侧栏用量行落在 sidebar.panellist，数据走独立的 statfs 路由

- **决定**：在左侧栏最下方、More 上方加一行「{卷名} 已占用 {百分比}」，由 volatile
  开关 `sidebarUsage` 控制（默认开）。行本身注册在 `sidebar.panellist`（面板行
  列表，More 紧跟其后），实时百分比注册在同一 id 的 `sidebar.panellist.trailing`
  （行尾非交互内联内容），再注册一个同 id 的 `main` 面板复用配置卡片。
  数据走新路由 `GET /dsh-tmp-memdisk/usage`：只做一次 statfs，1.5 秒 TTL 缓存 +
  并发合流，客户端 2 秒轮询且只在页面可见时请求。
- **理由**：用户要"接近实时"——配置页的 15 秒轮询与 `buildState()` 都不行：
  后者要清点全部内存盘、du 溢出目录、列模型目录，一次几十毫秒到几秒，按 2 秒
  的节拍调会把 CPU 和 IO 占住。statfs 是内核调用，没有子进程，轮询代价趋近于零。
  选 panellist 而不是 `sidebar.workspaces`（被工作区浏览器占着）或
  `sidebar.footer.action`（在 Settings 下方，即 More 之后），因为只有面板行
  正好落在 More 上方。行是可点按钮，点它会 `selectPanel(id)`，而布局对没有
  `main` 注册的 id 直接抛错，所以 main 注册是必需品，顺便让这一行成为回到
  配置页的入口。
- **代价**：折叠成窄条时这一行也在，只显示百分比（角标式）；`main` 槽里多了
  `tmpguard` 这个 key；新路由让 routes 测试的计数断言从 5 变 6（LESSONS
  2026-11-29 那条规矩的又一次验证）。卷名在 Windows 上只有盘符时取不到，
  退用"清点里观察到的挂载点→卷名"映射，配置页的 `buildState()` 顺手喂进来，
  侧栏路径上永远不起子进程。
- **验证**：先红后绿——`test/usage-snapshot.test.js` 12 例（名字优先级 / TTL /
  合流 / 不抛）、`test/sidebar-usage.test.js` 16 例（文案 / 轮询生命周期 /
  装拆）、routes 6 条、config 与 client-form 各 3 例新增；`npm run check`
  全绿（322 项）。`client.js` 重新构建，片段行数全部在 500 行预算内。
## 2026-12-01 · 修正座位：侧栏用量行改到 `sidebar.footer.action`（取代同日的 panellist 决定）

- **决定**：同一需求的座位从 `sidebar.panellist` + `sidebar.panellist.trailing` +
  `main` 三件套，改成 `sidebar.footer.action` 一处注册。这一行是纯展示的 `<div>`：
  没有 `onClick`、没有 `href`、`tabIndex` 为空，`role="status"` + `aria-live="polite"`，
  窄条时 `title` 给完整句子。
- **理由**：用户明确说「不是 Workspaces 上面，是 Workspaces 区块下面」，并且
  「这一行不需要可点，只显示当前占用百分比」。`sidebar.panellist` 渲染在
  Workspaces **上方**，且每行都是可点按钮（点了要 `selectPanel`，还得配同 id 的
  `main` 面板否则抛错）——两个特征都和要求相反。`sidebar.footer.action` 在
  `footArea` 里，排在 `sidebar.workspaces` 之后、`sidebar.settings` 之前，是普通
  容器，天然不可点，正好是"Workspaces 下面的一行简单信息"。
- **代价**：不再有"点这一行回到设置页"的入口（本来就是用户不要的）；`main` 槽里
  不再有 `tmpguard` 这个 key；三个注册变成一个，装拆更简单。`sidebar.panellist`
  与 `.trailing` 的相关代码全部删除。
- **验证**：`test/sidebar-usage.test.js` 17 例全绿，其中两例专门钉死这次修正——
  「座位：注册在 `sidebar.footer.action`，不占 Workspaces 上方的面板行」（断言
  `sidebar.panellist` / `.trailing` / `main` 都**不**出现）与「这一行不可点——没有
  按钮、没有链接、没有点击处理」。`test/client.test.js` 的静态断言同步反过来。
  `npm test` 324 项全绿。
